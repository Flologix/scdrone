import { describe, expect, test } from "vitest";
import { isContinuous, orbitPhases, orbitRateDegPerS, orbitStep, ORBIT_SPEED_MPS } from "./continuous.js";
import { distanceMeters, getBearing } from "./geodesy.js";
import { plan } from "./plan.js";
import type { Command } from "./command.js";
import type { Unit, WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const mkUnit = (id: string, lat: number, lng: number): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: { lat, lng }, altRelM: 20, velocity: ZERO, batteryPct: 90, armed: true, lastTelemetryAt: 0,
});
const world: WorldState = {
  units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4216, -75.6972), mkUnit("c", 45.4217, -75.6972)],
  nowMs: 0,
};
const around = { lat: 45.422, lng: -75.697 };
const orbit: Extract<Command, { verb: "orbit" }> = { verb: "orbit", units: ["a", "b", "c"], around, radius: 40 };
const phases = orbitPhases(plan(orbit, world), around);

describe("continuous verbs", () => {
  test("orbit and follow are continuous; nothing else is", () => {
    expect(isContinuous(orbit)).toBe(true);
    expect(isContinuous({ verb: "follow", units: ["a"], target: "b" })).toBe(true);
    expect(isContinuous({ verb: "goto", units: ["a"], at: around })).toBe(false);
  });
});

describe("orbitStep", () => {
  test("every setpoint stays on the ring, at every moment", () => {
    for (const t of [0, 1_000, 7_300, 60_000, 600_000]) {
      for (const s of orbitStep(orbit, phases, t)) {
        expect(distanceMeters(around.lat, around.lng, s.at!.lat, s.at!.lng)).toBeCloseTo(40, 0);
      }
    }
  });

  test("advances at the orbit ground speed", () => {
    // Arc length between two moments, over the time between them, is the speed.
    const a = orbitStep(orbit, phases, 10_000)[0]!;
    const b = orbitStep(orbit, phases, 11_000)[0]!;
    const dBearing = getBearing(around.lat, around.lng, b.at!.lat, b.at!.lng) -
      getBearing(around.lat, around.lng, a.at!.lat, a.at!.lng);
    const arc = (((dBearing + 360) % 360) * Math.PI / 180) * 40;
    expect(arc).toBeCloseTo(ORBIT_SPEED_MPS, 1);
  });

  test("keeps the units evenly spaced as they go round", () => {
    for (const t of [0, 13_000, 90_000]) {
      const b = orbitStep(orbit, phases, t)
        .map((s) => getBearing(around.lat, around.lng, s.at!.lat, s.at!.lng)).sort((x, y) => x - y);
      expect(b[1]! - b[0]!).toBeCloseTo(120, 0);
      expect(b[2]! - b[1]!).toBeCloseTo(120, 0);
    }
  });

  test("faces the centre", () => {
    const s = orbitStep(orbit, phases, 5_000)[0]!;
    expect(s.facingDeg).toBeCloseTo(getBearing(s.at!.lat, s.at!.lng, around.lat, around.lng), 1);
  });

  test("caps the angular rate on a tiny ring", () => {
    expect(orbitRateDegPerS(1)).toBe(30);
    expect(orbitRateDegPerS(0)).toBe(0);
  });
});
