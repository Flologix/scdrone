import { describe, expect, test } from "vitest";
import { DEFAULT_ENVELOPE, check, targetViolations, type Envelope } from "./envelope.js";
import { distanceMeters, movePoint } from "./geodesy.js";
import { clearLandingSpot, landingBlockers } from "./landing.js";
import type { Unit, WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const HOME = { lat: 45.4215, lng: -75.6972 };
const env: Envelope = { ...DEFAULT_ENVELOPE, home: HOME, geofenceRadiusM: 1_000, minSpacingM: 5 };

const at = (bearing: number, m: number) => {
  const [lat, lng] = movePoint(HOME.lat, HOME.lng, bearing, m);
  return { lat, lng };
};
const unit = (id: string, pos: { lat: number; lng: number }, altRelM: number, batteryPct = 12): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" }, position: pos, altRelM,
  velocity: ZERO, batteryPct, armed: altRelM > 0, lastTelemetryAt: 0,
});
const world = (...units: Unit[]): WorldState => ({ nowMs: 0, units });

/** Every claim clearLandingSpot makes about its answer, checked against the answer. */
function expectSpotHolds(id: string, w: WorldState, e: Envelope = env) {
  const me = w.units.find((u) => u.id === id)!;
  const spot = clearLandingSpot(id, e, w);
  expect(spot).not.toBeNull();
  // Nothing underneath it there.
  expect(landingBlockers(id, w, e.minSpacingM, spot!)).toEqual([]);
  // The transit is a legal goto at its altitude.
  expect(targetViolations([{ unitId: id, at: spot!, altRelM: me.altRelM, facingDeg: null }], e, w, [id])).toEqual([]);
  // And once there, the envelope lets it land.
  const there = world(...w.units.map((u) => (u.id === id ? { ...u, position: spot! } : u)));
  expect(check({ id: "x", command: { verb: "land", units: [id] }, issuedBy: { kind: "watchdog" }, issuedAt: 0 }, e, there).kind).toBe("pass");
  return spot!;
}

describe("landingBlockers", () => {
  test("an aircraft over a parked one is blocked by it", () => {
    const w = world(unit("air", at(0, 2), 15), unit("parked", HOME, 0));
    expect(landingBlockers("air", w, 5)).toEqual(["parked"]);
    expect(landingBlockers("parked", w, 5)).toEqual([]);
  });

  test("in a stack the bottom lands in place and everything above it is blocked", () => {
    const w = world(unit("top", HOME, 40), unit("mid", HOME, 25), unit("bottom", HOME, 10));
    expect(landingBlockers("bottom", w, 5)).toEqual([]);
    expect(landingBlockers("mid", w, 5)).toEqual(["bottom"]);
    expect(landingBlockers("top", w, 5).sort()).toEqual(["bottom", "mid"]);
  });

  test("side by side at one altitude, exactly one of the pair must move", () => {
    const w = world(unit("a", HOME, 20), unit("b", at(90, 3), 20));
    const blocked = ["a", "b"].filter((id) => landingBlockers(id, w, 5).length > 0);
    expect(blocked).toHaveLength(1);
  });

  test("an aircraft at or beyond the spacing floor does not block", () => {
    const w = world(unit("air", at(90, 5.01), 15), unit("parked", HOME, 0));
    expect(landingBlockers("air", w, 5)).toEqual([]);
  });
});

describe("clearLandingSpot", () => {
  test("over a parked aircraft: a spot that holds, on the nearest ring", () => {
    const w = world(unit("air", HOME, 15), unit("parked", at(45, 1), 0));
    const spot = expectSpotHolds("air", w);
    expect(distanceMeters(HOME.lat, HOME.lng, spot.lat, spot.lng)).toBeCloseTo(7.5, 1);
  });

  test("the top of a stack over a parked row still finds somewhere", () => {
    // SITL's pad row: aircraft parked 25 m apart east–west, one more landed in between.
    const w = world(
      unit("top", at(90, 25), 30),
      ...[0, 12.5, 25, 37.5, 50].map((m, i) => unit(`p${i}`, at(90, m), 0)),
    );
    expectSpotHolds("top", w);
  });

  test("none when the only clear ground is outside the fence", () => {
    const tight = { ...env, geofenceRadiusM: 4 };
    const w = world(unit("air", HOME, 15), unit("parked", HOME, 0));
    expect(clearLandingSpot("air", tight, w)).toBeNull();
  });
});

describe("check — recovery verbs and the watchdog", () => {
  const order = (verb: "land" | "halt" | "goto", units: string[], kind: "pilot" | "watchdog" | "agent" = "pilot", dest = HOME) => ({
    id: "x",
    command: verb === "goto" ? { verb, units, at: dest } : { verb, units },
    issuedBy: kind === "agent" ? { kind, agentId: "mcp:t" } : { kind },
    issuedAt: 0,
  }) as Parameters<typeof check>[0];

  test("an aircraft outside the fence may still land and halt, but not go further out", () => {
    const w = world(unit("a", at(0, 1_200), 30, 90));
    expect(check(order("land", ["a"]), env, w).kind).toBe("pass");
    expect(check(order("halt", ["a"]), env, w).kind).toBe("pass");
    expect(check(order("goto", ["a"], "pilot", at(0, 1_500)), env, w).kind).toBe("violate");
  });

  test("halt next to another aircraft passes; landing onto a parked one does not", () => {
    const w = world(unit("a", HOME, 15, 90), unit("b", at(90, 2), 15, 90), unit("parked", at(270, 1), 0, 90));
    expect(check(order("halt", ["a", "b"]), env, w).kind).toBe("pass");
    const land = check(order("land", ["a"]), env, w);
    expect(land.kind).toBe("violate");
    if (land.kind === "violate") expect(land.violations.map((v) => v.rule)).toContain("min_spacing");
  });

  test("the watchdog may move an aircraft below the floor; nobody else may", () => {
    const w = world(unit("a", HOME, 15, 3));
    const dest = at(0, 10);
    expect(check(order("goto", ["a"], "watchdog", dest), env, w).kind).toBe("pass");
    expect(check(order("goto", ["a"], "pilot", dest), env, w).kind).toBe("violate");
    expect(check(order("goto", ["a"], "agent", dest), env, w).kind).toBe("violate");
  });

  test("below the reserve the watchdog does not queue for approval; a pilot does", () => {
    const w = world(unit("a", HOME, 15, 12));
    const dest = at(0, 10);
    expect(check(order("goto", ["a"], "watchdog", dest), env, w).kind).toBe("pass");
    expect(check(order("goto", ["a"], "pilot", dest), env, w).kind).toBe("exceeds-authority");
  });

  test("the watchdog is still bound by the hard limits that are not about the battery", () => {
    const w = world(unit("a", HOME, 15, 3));
    expect(check(order("goto", ["a"], "watchdog", at(0, 5_000)), env, w).kind).toBe("violate");
  });
});
