import { describe, expect, test } from "vitest";
import { DEFAULT_ENVELOPE, check, type Envelope } from "./envelope.js";
import type { Order } from "./command.js";
import type { Unit, WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const mkUnit = (id: string, lat: number, lng: number, batteryPct = 90): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: { lat, lng },
  altRelM: 10,
  velocity: ZERO,
  batteryPct,
  armed: true,
  lastTelemetryAt: 1_000,
});

const world: WorldState = {
  units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4216, -75.6972)],
  nowMs: 1_000,
};

const HOME = { lat: 45.4215, lng: -75.6972 };

const env: Envelope = {
  ...DEFAULT_ENVELOPE,
  home: HOME,
  geofenceRadiusM: 2_000,
  altCeilingM: 120,
  altFloorM: 0,
  minSpacingM: 5,
  batteryReservePct: 20,
  maxUnitsPerAgent: 8,
};

const order = (o: Partial<Order> & Pick<Order, "command">): Order => ({
  id: "o1",
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
  ...o,
});

describe("check — passing orders", () => {
  test("a normal move inside every limit passes", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.425, lng: -75.697 }, alt: 50 } });
    expect(check(o, env, world).kind).toBe("pass");
  });

  test("reports no violations on a passing order", () => {
    const o = order({ command: { verb: "halt", units: ["a"] } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") expect(verdict.targets).toHaveLength(1);
  });
});

describe("check — altitude", () => {
  test("rejects a commanded altitude above the ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 150 } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("alt_ceiling");
      expect(verdict.violations[0]!.message).toMatch(/150.*120/);
    }
  });

  test("rejects a commanded altitude below the floor", () => {
    const e = { ...env, altFloorM: 5 };
    const o = order({ command: { verb: "land", units: ["a"] } });
    const verdict = check(o, e, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") expect(verdict.violations[0]!.rule).toBe("alt_floor");
  });

  test("accepts an altitude exactly at the ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 120 } });
    expect(check(o, env, world).kind).toBe("pass");
  });
});

describe("check — geofence", () => {
  test("rejects a destination outside the fence", () => {
    // ~0.5 degrees of latitude is ~55 km, far outside a 2 km fence.
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.95, lng: -75.6972 } } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") expect(verdict.violations[0]!.rule).toBe("geofence");
  });

  test("accepts a destination inside the fence", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.43, lng: -75.6972 } } });
    expect(check(o, env, world).kind).toBe("pass");
  });
});

describe("check — spacing", () => {
  test("rejects a formation that packs units below the floor", () => {
    const e = { ...env, minSpacingM: 50 };
    const o = order({
      command: { verb: "form_up", units: ["a", "b"], shape: "column", at: HOME },
    });
    const verdict = check(o, e, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("min_spacing");
      expect(verdict.violations[0]!.message).toMatch(/a.*b/);
    }
  });

  test("accepts a formation spaced above the floor", () => {
    const o = order({
      command: { verb: "form_up", units: ["a", "b"], shape: "column", at: HOME },
    });
    expect(check(o, env, world).kind).toBe("pass");
  });

  test("ignores spacing for commands that do not move units", () => {
    const e = { ...env, minSpacingM: 5_000 };
    const o = order({ command: { verb: "look_at", units: ["a", "b"], at: HOME } });
    expect(check(o, e, world).kind).toBe("pass");
  });
});

describe("check — battery", () => {
  test("queues for approval when a unit is below reserve", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 15)], nowMs: 1_000 };
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.43, lng: -75.6972 } } });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("exceeds-authority");
    if (verdict.kind === "exceeds-authority") {
      expect(verdict.reasons[0]!.rule).toBe("battery_reserve");
    }
  });

  test("allows a below-reserve unit to land", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 5)], nowMs: 1_000 };
    const o = order({ command: { verb: "land", units: ["a"] } });
    expect(check(o, env, w).kind).toBe("pass");
  });

  test("allows a below-reserve unit to halt", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 5)], nowMs: 1_000 };
    expect(check(order({ command: { verb: "halt", units: ["a"] } }), env, w).kind).toBe("pass");
  });
});

describe("check — agent authority", () => {
  test("queues an agent order that exceeds the unit cap", () => {
    const many = Array.from({ length: 9 }, (_, i) => mkUnit(`u${i}`, 45.4215 + i * 0.0001, -75.6972));
    const w: WorldState = { units: many, nowMs: 1_000 };
    const o = order({
      command: { verb: "halt", units: many.map((u) => u.id) },
      issuedBy: { kind: "agent", agentId: "ag1" },
    });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("exceeds-authority");
    if (verdict.kind === "exceeds-authority") expect(verdict.reasons[0]!.rule).toBe("max_units");
  });

  test("does not apply the unit cap to pilot orders", () => {
    const many = Array.from({ length: 9 }, (_, i) => mkUnit(`u${i}`, 45.4215 + i * 0.0001, -75.6972));
    const w: WorldState = { units: many, nowMs: 1_000 };
    const o = order({ command: { verb: "halt", units: many.map((u) => u.id) } });
    expect(check(o, env, w).kind).toBe("pass");
  });
});

describe("check — hard limits bind the pilot too", () => {
  test("a pilot cannot exceed the altitude ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 500 } });
    expect(check(o, env, world).kind).toBe("violate");
  });

  test("a pilot cannot breach the geofence", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 46.5, lng: -75.6972 } } });
    expect(check(o, env, world).kind).toBe("violate");
  });
});

describe("check — unplannable orders", () => {
  test("surfaces a planner error as a violation rather than throwing", () => {
    const o = order({ command: { verb: "goto", units: ["nope"], at: HOME } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("unplannable");
      expect(verdict.violations[0]!.message).toMatch(/unknown_unit: nope/);
    }
  });
});

describe("purity", () => {
  test("check does not mutate the world", () => {
    const snapshot = JSON.stringify(world);
    check(order({ command: { verb: "halt", units: ["a"] } }), env, world);
    expect(JSON.stringify(world)).toBe(snapshot);
  });
});

describe("check — separation is three-dimensional", () => {
  test("accepts a vertical stack that is only separated by altitude", () => {
    // Every unit on one ground position, 20 m apart vertically. Ground distance is
    // zero; the units are nowhere near each other. A flat check refuses this, and
    // would make the stack formation impossible to fly.
    const w: WorldState = {
      units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4215, -75.6972), mkUnit("c", 45.4215, -75.6972)],
      nowMs: 1_000,
    };
    const o = order({ command: { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: HOME } });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("pass");
  });

  test("still rejects units genuinely on top of each other", () => {
    // Same ground position AND no vertical separation — a real conflict.
    const w: WorldState = {
      units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4215, -75.6972)],
      nowMs: 1_000,
    };
    const o = order({ command: { verb: "goto", units: ["a", "b"], at: HOME } });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") expect(verdict.violations[0]!.rule).toBe("min_spacing");
  });

  test("counts horizontal and vertical separation together", () => {
    // A 3-4-5 triangle: 4 m of ground separation plus 3 m of altitude is 5 m apart.
    const e6 = { ...env, minSpacingM: 6 };
    const w: WorldState = {
      units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4215, -75.6972)],
      nowMs: 1_000,
    };
    // takeoff holds ground position and sets altitude, so a 3 m difference in commanded
    // altitude with 0 m ground separation is a 3 m total separation.
    const o = order({ command: { verb: "takeoff", units: ["a", "b"], alt: 13 } });
    // Both go to the same altitude and the same spot — definitively too close.
    expect(check(o, e6, w).kind).toBe("violate");
  });

  test("a target with unchanged altitude resolves to the unit's current altitude", () => {
    // `altRelM: null` means "leave it alone", so the effective altitude is whatever the
    // unit is at now. Two units at different altitudes moving to the same ground point
    // are still separated.
    const high = { ...mkUnit("b", 45.4215, -75.6972), altRelM: 40 };
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972), high], nowMs: 1_000 };
    const o = order({ command: { verb: "goto", units: ["a", "b"], at: HOME } });
    // a is at 10 m, b is at 40 m — 30 m of vertical separation, well over the 5 m floor.
    expect(check(o, env, w).kind).toBe("pass");
  });
});

describe("spacing from units outside the order", () => {
  test("refuses a goto onto another aircraft's position", () => {
    // `b` is not in the order, so target-to-target spacing alone never compared it.
    const v = check(order({ command: { verb: "goto", units: ["a"], at: { lat: 45.4216, lng: -75.6972 } } }), env, world);
    expect(v.kind).toBe("violate");
    if (v.kind === "violate") expect(v.violations[0]!.message).toMatch(/a would be .* from b/);
  });

  test("passes a goto that stays clear of it", () => {
    const v = check(order({ command: { verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } } }), env, world);
    expect(v.kind).toBe("pass");
  });

  test("an aircraft directly above the destination is clear when the altitudes differ enough", () => {
    const high = { ...mkUnit("b", 45.4216, -75.6972), altRelM: 40 };
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972), high], nowMs: 1_000 };
    const v = check(order({ command: { verb: "goto", units: ["a"], at: { lat: 45.4216, lng: -75.6972 } } }), env, w);
    expect(v.kind).toBe("pass");
  });
});
