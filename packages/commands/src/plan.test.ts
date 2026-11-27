import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing } from "./geodesy.js";
import { DEFAULT_SPACING_M, VEHICLE_MIN_SPACING_M } from "./formationGeometry.js";
import { plan } from "./plan.js";
import type { Command } from "./command.js";
import type { Unit, WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const mkUnit = (id: string, lat: number | null, lng: number | null): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: lat != null && lng != null ? { lat, lng } : null,
  altRelM: 10,
  velocity: ZERO,
  batteryPct: 90,
  armed: true,
  lastTelemetryAt: 1_000,
});

/** Three units in a tight cluster near Ottawa. */
const world: WorldState = {
  units: [
    mkUnit("a", 45.4215, -75.6972),
    mkUnit("b", 45.4216, -75.6972),
    mkUnit("c", 45.4217, -75.6972),
  ],
  nowMs: 1_000,
};

const DEST = { lat: 45.5, lng: -75.6 };

describe("goto", () => {
  test("emits one target per unit, in command order", () => {
    const cmd: Command = { verb: "goto", units: ["a", "b", "c"], at: DEST };
    expect(plan(cmd, world).map((t) => t.unitId)).toEqual(["a", "b", "c"]);
  });

  test("preserves relative arrangement by translating the centroid", () => {
    const cmd: Command = { verb: "goto", units: ["a", "b", "c"], at: DEST };
    const targets = plan(cmd, world);
    // The spread between units must survive the move.
    const before = distanceMeters(45.4215, -75.6972, 45.4217, -75.6972);
    const after = distanceMeters(
      targets[0]!.at!.lat, targets[0]!.at!.lng,
      targets[2]!.at!.lat, targets[2]!.at!.lng,
    );
    expect(after).toBeCloseTo(before, 1);
  });

  test("lands the group centroid on the destination", () => {
    const targets = plan({ verb: "goto", units: ["a", "b", "c"], at: DEST }, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    const meanLng = targets.reduce((s, t) => s + t.at!.lng, 0) / 3;
    expect(distanceMeters(meanLat, meanLng, DEST.lat, DEST.lng)).toBeLessThan(1);
  });

  test("passes altitude through when given", () => {
    const targets = plan({ verb: "goto", units: ["a"], at: DEST, alt: 45 }, world);
    expect(targets[0]!.altRelM).toBe(45);
  });

  test("leaves altitude null when not given", () => {
    const targets = plan({ verb: "goto", units: ["a"], at: DEST }, world);
    expect(targets[0]!.altRelM).toBeNull();
  });

  test("throws when a unit has no known position", () => {
    const w: WorldState = { units: [mkUnit("ghost", null, null)], nowMs: 1_000 };
    expect(() => plan({ verb: "goto", units: ["ghost"], at: DEST }, w)).toThrowError(
      /no_position: ghost/,
    );
  });
});

describe("form_up", () => {
  test("with `at` centres the formation on that point", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "sweep", at: DEST };
    const targets = plan(cmd, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    const meanLng = targets.reduce((s, t) => s + t.at!.lng, 0) / 3;
    expect(distanceMeters(meanLat, meanLng, DEST.lat, DEST.lng)).toBeLessThan(1);
  });

  test("without `at` forms up in place at the current centroid", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "sweep" };
    const targets = plan(cmd, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    expect(meanLat).toBeCloseTo(45.4216, 3);
  });

  test("derives bearing from centroid to destination, not from a parameter", () => {
    // Destination is north-east of the cluster, so a column must trail south-west.
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "column", at: DEST };
    const targets = plan(cmd, world);
    const lead = targets.find((t) => t.unitId === "c")!; // northernmost unit leads
    const expectedBearing = getBearing(45.4216, -75.6972, DEST.lat, DEST.lng);
    expect(lead.facingDeg).toBeCloseTo(expectedBearing, 0);
  });

  test("faces north when forming up in place with no travel direction", () => {
    const targets = plan({ verb: "form_up", units: ["a", "b"], shape: "column" }, world);
    expect(targets[0]!.facingDeg).toBe(0);
  });

  test("assigns distinct slots to every unit", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "square", at: DEST },
      world,
    );
    const keys = targets.map((t) => `${t.at!.lat.toFixed(7)},${t.at!.lng.toFixed(7)}`);
    expect(new Set(keys).size).toBe(3);
  });

  test("uses the vehicle spacing floor for fixed-wing", () => {
    const fw: WorldState = {
      units: [
        { ...mkUnit("f1", 45.4215, -75.6972), vehicleClass: "fixed_wing" },
        { ...mkUnit("f2", 45.4216, -75.6972), vehicleClass: "fixed_wing" },
      ],
      nowMs: 1_000,
    };
    const targets = plan({ verb: "form_up", units: ["f1", "f2"], shape: "column", at: DEST }, fw);
    const gap = distanceMeters(
      targets[0]!.at!.lat, targets[0]!.at!.lng,
      targets[1]!.at!.lat, targets[1]!.at!.lng,
    );
    // Intent: fixed-wing is raised from the 20 m multicopter default to its 50 m floor.
    //
    // Tolerance is 1 cm, which expresses that intent without pinning the test to a
    // particular map projection. Slot placement is a local approximation, and valid
    // methods disagree at the sub-millimetre level: a two-leg great-circle offset and a
    // linear tangent plane differ by ~70 micrometres on a diagonal bearing (and not at
    // all on cardinals). A tolerance tighter than that gap tests the projection, not the
    // spacing floor. 1 cm still detects the 30 m difference it exists to catch, 3000x over.
    expect(gap).toBeCloseTo(VEHICLE_MIN_SPACING_M.fixed_wing, 2);
    // And prove the floor actually applied rather than the default.
    expect(gap).toBeGreaterThan(DEFAULT_SPACING_M);
  });
});

describe("takeoff", () => {
  test("holds position and sets altitude", () => {
    const targets = plan({ verb: "takeoff", units: ["a"], alt: 30 }, world);
    expect(targets[0]!.altRelM).toBe(30);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
  });
});

describe("land and halt", () => {
  test("land targets ground level at the current position", () => {
    const targets = plan({ verb: "land", units: ["a"] }, world);
    expect(targets[0]!.altRelM).toBe(0);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
  });

  test("halt holds position and leaves altitude alone", () => {
    const targets = plan({ verb: "halt", units: ["a"] }, world);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
    expect(targets[0]!.altRelM).toBeNull();
  });
});

describe("orbit", () => {
  test("distributes units evenly around the circle at the given radius", () => {
    const cmd: Command = {
      verb: "orbit",
      units: ["a", "b", "c"],
      around: DEST,
      radius: 100,
    };
    const targets = plan(cmd, world);
    for (const t of targets) {
      expect(distanceMeters(DEST.lat, DEST.lng, t.at!.lat, t.at!.lng)).toBeCloseTo(100, 0);
    }
    const bearings = targets
      .map((t) => getBearing(DEST.lat, DEST.lng, t.at!.lat, t.at!.lng))
      .sort((x, y) => x - y);
    expect(bearings[1]! - bearings[0]!).toBeCloseTo(120, 0);
  });

  test("faces each unit inward toward the orbit centre", () => {
    const targets = plan(
      { verb: "orbit", units: ["a"], around: DEST, radius: 100 },
      world,
    );
    const inward = getBearing(targets[0]!.at!.lat, targets[0]!.at!.lng, DEST.lat, DEST.lng);
    expect(targets[0]!.facingDeg).toBeCloseTo(inward, 0);
  });
});

describe("follow", () => {
  // Changed deliberately, not by a refactor: this test used to assert that a follower
  // targets the leader's exact position, which in SITL flies it into the leader. The
  // property that matters is the opposite one — station is near the leader, never on it.
  test("holds station near the leader, never on it", () => {
    const targets = plan({ verb: "follow", units: ["a"], target: "c" }, world);
    const d = distanceMeters(targets[0]!.at!.lat, targets[0]!.at!.lng, 45.4217, -75.6972);
    expect(d).toBeGreaterThanOrEqual(VEHICLE_MIN_SPACING_M.multicopter);
    expect(d).toBeLessThan(DEFAULT_SPACING_M * 2);
  });

  test("gives every follower its own slot, spaced apart and clear of the leader", () => {
    const w: WorldState = {
      units: [
        mkUnit("lead", 45.4215, -75.6972),
        mkUnit("f1", 45.4205, -75.6975), mkUnit("f2", 45.4205, -75.6969), mkUnit("f3", 45.4200, -75.6972),
      ],
      nowMs: 1_000,
    };
    const targets = plan({ verb: "follow", units: ["f1", "f2", "f3"], target: "lead" }, w);
    const pts = [{ lat: 45.4215, lng: -75.6972 }, ...targets.map((t) => t.at!)];
    for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) {
      expect(distanceMeters(pts[i]!.lat, pts[i]!.lng, pts[j]!.lat, pts[j]!.lng))
        .toBeGreaterThanOrEqual(VEHICLE_MIN_SPACING_M.multicopter);
    }
  });

  test("trails a moving leader: station is behind it along its course", () => {
    const lead = { ...mkUnit("lead", 45.4215, -75.6972), velocity: { e: 5, n: 0, u: 0 } };
    const w: WorldState = { units: [lead, mkUnit("f", 45.4215, -75.6990)], nowMs: 1_000 };
    const [t] = plan({ verb: "follow", units: ["f"], target: "lead" }, w);
    // Leader heads east, so the follower's station is west of it.
    expect(t!.at!.lng).toBeLessThan(-75.6972);
    expect(t!.facingDeg).toBeCloseTo(90, 0);
  });

  test("matches the leader's altitude once it is flying", () => {
    const lead = { ...mkUnit("lead", 45.4215, -75.6972), altRelM: 35 };
    const w: WorldState = { units: [lead, mkUnit("f", 45.4205, -75.6972)], nowMs: 1_000 };
    expect(plan({ verb: "follow", units: ["f"], target: "lead" }, w)[0]!.altRelM).toBe(35);
  });

  test("throws when the target is also a follower", () => {
    expect(() => plan({ verb: "follow", units: ["a", "c"], target: "c" }, world)).toThrowError(
      /self_follow: c/,
    );
  });

  test("throws when the target has no known position", () => {
    const w: WorldState = {
      units: [mkUnit("a", 45, -75), mkUnit("ghost", null, null)],
      nowMs: 1_000,
    };
    expect(() => plan({ verb: "follow", units: ["a"], target: "ghost" }, w)).toThrowError(
      /no_position: ghost/,
    );
  });
});

describe("look_at", () => {
  test("does not move the unit but sets facing toward the point", () => {
    const targets = plan({ verb: "look_at", units: ["a"], at: DEST }, world);
    expect(targets[0]!.at).toBeNull();
    const expected = getBearing(45.4215, -75.6972, DEST.lat, DEST.lng);
    expect(targets[0]!.facingDeg).toBeCloseTo(expected, 1);
  });
});

describe("purity", () => {
  test("does not mutate the world it is given", () => {
    const snapshot = JSON.stringify(world);
    plan({ verb: "form_up", units: ["a", "b", "c"], shape: "wedge", at: DEST }, world);
    expect(JSON.stringify(world)).toBe(snapshot);
  });

  test("is deterministic across repeated calls", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "scattered", at: DEST };
    expect(plan(cmd, world)).toEqual(plan(cmd, world));
  });
});

describe("form_up in three dimensions", () => {
  test("a level formation leaves altitude unchanged", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "wedge", at: DEST },
      world,
    );
    for (const t of targets) expect(t.altRelM).toBeNull();
  });

  test("stack assigns every unit an explicit altitude, including the base layer", () => {
    // Units sit at altRelM 10 in the fixture and the multicopter spacing is 20 m, so
    // the layers land at 10 / 30 / 50. The base unit gets an explicit 10 rather than
    // null — a vertical formation commands the whole stack, not just the upper layers.
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    expect(targets.every((t) => t.altRelM !== null)).toBe(true);
    expect(targets.map((t) => t.altRelM!).sort((x, y) => x - y)).toEqual([10, 30, 50]);
  });

  test("stack puts every unit on the same ground position", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    for (const t of targets) {
      expect(distanceMeters(t.at!.lat, t.at!.lng, DEST.lat, DEST.lng)).toBeLessThan(1);
    }
  });

  test("every unit gets a distinct layer — no two share an altitude", () => {
    // Guards the failure mode where slots are keyed by ground position: a stack puts
    // them all on one lat/lng, so keying that way would collapse them onto one layer.
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    expect(new Set(targets.map((t) => t.altRelM)).size).toBe(3);
  });
});
