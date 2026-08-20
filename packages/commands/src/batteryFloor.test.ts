// A hard floor beneath the battery reserve.
//
// The reserve is an authority limit: legal but beyond what was delegated, so an operator
// can approve it. That is the right shape for "20% is low" — a pilot may well decide the
// flight is worth it. It is the wrong shape near zero, where approving is not a judgement
// call but a crash, and the approve button makes it exactly one click away.

import { describe, expect, test } from "vitest";
import { check, DEFAULT_ENVELOPE, type Envelope } from "./envelope.js";
import type { Order } from "./command.js";
import type { Unit, WorldState } from "./world.js";

const envelope: Envelope = { ...DEFAULT_ENVELOPE, home: { lat: -35.363262, lng: 149.165237 } };

const unit = (batteryPct: number): Unit => ({
  id: "u-1", name: "u-1", vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: { lat: -35.363262, lng: 149.165237 }, altRelM: 30,
  velocity: { e: 0, n: 0, u: 0 }, batteryPct, armed: true, lastTelemetryAt: 0,
});

const world = (batteryPct: number): WorldState => ({ nowMs: 0, units: [unit(batteryPct)] });

const order = (verb: "goto" | "land" | "halt" | "move"): Order => ({
  id: "o", issuedBy: { kind: "pilot" }, issuedAt: 0,
  command:
    verb === "goto" ? { verb, units: ["u-1"], at: { lat: -35.3630, lng: 149.1655 } }
    : verb === "move" ? { verb, units: ["u-1"], bearingDeg: 0, distanceM: 40 }
    : { verb, units: ["u-1"] },
});

describe("battery floor", () => {
  test("below the floor a movement order is refused outright, not queued", () => {
    // `violate`, not `exceeds-authority` — there is no approve button on a violation.
    const v = check(order("goto"), envelope, world(2));
    expect(v.kind).toBe("violate");
    if (v.kind !== "violate") return;
    expect(v.violations[0]!.rule).toBe("battery_floor");
  });

  test("the same order between floor and reserve still asks a human", () => {
    // 12% is low but flyable, and that judgement belongs to the operator.
    expect(check(order("goto"), envelope, world(12)).kind).toBe("exceeds-authority");
  });

  test("above the reserve it simply passes", () => {
    expect(check(order("goto"), envelope, world(80)).kind).toBe("pass");
  });

  test("move is refused below the floor too — every verb that flies is", () => {
    expect(check(order("move"), envelope, world(1)).kind).toBe("violate");
  });

  test("land is always allowed, however flat the battery", () => {
    // Refusing the one order that ends the flight safely would be the worst possible rule.
    expect(check(order("land"), envelope, world(0)).kind).toBe("pass");
  });

  test("halt is always allowed too", () => {
    expect(check(order("halt"), envelope, world(0)).kind).toBe("pass");
  });

  test("the floor sits below the reserve by default", () => {
    expect(DEFAULT_ENVELOPE.batteryFloorPct).toBeLessThan(DEFAULT_ENVELOPE.batteryReservePct);
    expect(DEFAULT_ENVELOPE.batteryFloorPct).toBeGreaterThan(0);
  });

  test("a floor of zero disables it, leaving the reserve to do the work", () => {
    // Somebody testing on a bench with a flat pack should be able to turn it off, and it
    // should be an explicit act rather than a side effect.
    const off: Envelope = { ...envelope, batteryFloorPct: 0 };
    expect(check(order("goto"), off, world(0)).kind).toBe("exceeds-authority");
  });

  test("the message names the floor, so the refusal explains itself", () => {
    const v = check(order("goto"), envelope, world(3));
    if (v.kind !== "violate") throw new Error("expected a violation");
    expect(v.violations[0]!.message).toMatch(/3%/);
    expect(v.violations[0]!.message).toMatch(new RegExp(`${DEFAULT_ENVELOPE.batteryFloorPct}%`));
  });
});
