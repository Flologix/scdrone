// `move` — relative movement expressed symbolically.
//
// Added after measuring that a 7B cannot compute destination coordinates: asked for
// 80 m north it emitted 10 m, for 200 m it emitted 10 m south. It ignores the requested
// distance and gets the hemisphere sign wrong about half the time.
//
// The fix is the spec's own Rule 2 — commands carry symbols, never computed geometry.
// The model states a bearing and a distance, both integers lifted straight out of the
// objective, and plan() does the trigonometry it already does correctly.

import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing } from "./geodesy.js";
import type { LatLng } from "./types.js";
import { plan } from "./plan.js";
import { parseToolCall, commandTools } from "./tools.js";
import type { Unit, WorldState } from "./world.js";

const at = (lat: number, lng: number): Unit => ({
  id: `u-${lat}-${lng}`, name: "u", vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: { lat, lng }, altRelM: 30, velocity: { e: 0, n: 0, u: 0 },
  batteryPct: 90, armed: true, lastTelemetryAt: 0,
});

const HOME = { lat: -35.363262, lng: 149.165237 };

/** distanceMeters takes four numbers; these tests think in points. */
const apart = (a: LatLng, b: LatLng) => distanceMeters(a.lat, a.lng, b.lat, b.lng);
const one = (): { world: WorldState; id: string } => {
  const u = at(HOME.lat, HOME.lng);
  return { world: { nowMs: 0, units: [u] }, id: u.id };
};

describe("plan(move)", () => {
  test("moves the requested distance", () => {
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 0, distanceM: 80 }, world);
    expect(apart(HOME, t!.at!)).toBeCloseTo(80, 0);
  });

  test("bearing 0 is north — latitude increases in the southern hemisphere", () => {
    // The exact failure measured against the model. Here it is arithmetic, not a guess.
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 0, distanceM: 100 }, world);
    expect(t!.at!.lat).toBeGreaterThan(HOME.lat);
  });

  test("bearing 180 is south", () => {
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 180, distanceM: 100 }, world);
    expect(t!.at!.lat).toBeLessThan(HOME.lat);
  });

  test("bearing 90 is east", () => {
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 90, distanceM: 100 }, world);
    expect(t!.at!.lng).toBeGreaterThan(HOME.lng);
    expect(t!.at!.lat).toBeCloseTo(HOME.lat, 4);
  });

  test("bearing 270 is west", () => {
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 270, distanceM: 100 }, world);
    expect(t!.at!.lng).toBeLessThan(HOME.lng);
  });

  test("distance and bearing round-trip through the geodesy", () => {
    const { world, id } = one();
    for (const bearing of [0, 45, 90, 135, 180, 225, 270, 315]) {
      const [t] = plan({ verb: "move", units: [id], bearingDeg: bearing, distanceM: 250 }, world);
      expect(apart(HOME, t!.at!)).toBeCloseTo(250, 0);
      // Signed difference in [-180, 180). A faithful round-trip leaves it at zero.
      const back = getBearing(HOME.lat, HOME.lng, t!.at!.lat, t!.at!.lng);
      const delta = ((back - bearing + 540) % 360) - 180;
      expect(delta).toBeCloseTo(0, 1);
    }
  });

  test("translates a group rigidly, preserving its arrangement", () => {
    // Same rule as goto: a plain move must not rearrange the formation.
    const a = at(HOME.lat, HOME.lng);
    const b = at(HOME.lat + 0.0009, HOME.lng);
    const world: WorldState = { nowMs: 0, units: [a, b] };
    const targets = plan({ verb: "move", units: [a.id, b.id], bearingDeg: 90, distanceM: 100 }, world);
    const before = apart(a.position!, b.position!);
    const after = apart(targets[0]!.at!, targets[1]!.at!);
    expect(after).toBeCloseTo(before, 1);
  });

  test("carries an altitude when given, and leaves it alone otherwise", () => {
    const { world, id } = one();
    expect(plan({ verb: "move", units: [id], bearingDeg: 0, distanceM: 50, alt: 45 }, world)[0]!.altRelM).toBe(45);
    expect(plan({ verb: "move", units: [id], bearingDeg: 0, distanceM: 50 }, world)[0]!.altRelM).toBeNull();
  });

  test("a zero distance holds station", () => {
    const { world, id } = one();
    const [t] = plan({ verb: "move", units: [id], bearingDeg: 0, distanceM: 0 }, world);
    expect(apart(HOME, t!.at!)).toBeCloseTo(0, 3);
  });
});

describe("parseToolCall(move)", () => {
  test("parses a well-formed call", () => {
    expect(parseToolCall("move", { units: ["u-1"], bearing_deg: 0, distance_m: 80 }))
      .toEqual({ verb: "move", units: ["u-1"], bearingDeg: 0, distanceM: 80 });
  });

  test("normalises a bearing outside 0-360", () => {
    expect(parseToolCall("move", { units: ["u-1"], bearing_deg: 450, distance_m: 10 }))
      .toMatchObject({ bearingDeg: 90 });
    expect(parseToolCall("move", { units: ["u-1"], bearing_deg: -90, distance_m: 10 }))
      .toMatchObject({ bearingDeg: 270 });
  });

  test("rejects a missing distance", () => {
    expect(() => parseToolCall("move", { units: ["u-1"], bearing_deg: 0 })).toThrowError(/distance_m/);
  });

  test("rejects a negative distance — bearing carries the direction", () => {
    expect(() => parseToolCall("move", { units: ["u-1"], bearing_deg: 0, distance_m: -5 }))
      .toThrowError(/distance_m/);
  });

  test("rejects a non-numeric bearing", () => {
    expect(() => parseToolCall("move", { units: ["u-1"], bearing_deg: "north", distance_m: 10 }))
      .toThrowError(/bearing_deg/);
  });

  test("carries an optional altitude", () => {
    expect(parseToolCall("move", { units: ["u-1"], bearing_deg: 0, distance_m: 10, alt: 40 }))
      .toMatchObject({ alt: 40 });
  });
});

describe("tool surface", () => {
  test("move is offered to the model", () => {
    const t = commandTools().find((x) => x.function.name === "move");
    expect(t).toBeDefined();
    expect(t!.function.parameters.required).toEqual(["units", "bearing_deg", "distance_m"]);
  });

  test("its description tells the model not to compute coordinates", () => {
    // The whole point of the verb. If this wording is lost, the model goes back to
    // hallucinating latitudes into goto.
    const t = commandTools().find((x) => x.function.name === "move")!;
    expect(t.function.description.toLowerCase()).toMatch(/prefer|instead of|rather than/);
  });
});
