import { describe, expect, test } from "vitest";
import { DEFAULT_ENVELOPE, type TelemetrySample } from "@scdrone/commands";
import { preflight } from "./preflight.js";

const HOME = { lat: -35.363262, lng: 149.165237 };
const ENV = { ...DEFAULT_ENVELOPE, home: HOME };
const NOW = 1_000_000;
const ready: TelemetrySample = {
  lat: HOME.lat, lng: HOME.lng, altRelM: 0, altMslM: null, speedMps: 0, velocityENU: { e: 0, n: 0, u: 0 },
  headingDeg: 0, batteryPct: 95, armed: false, mode: "STABILIZE", ekfOk: true, gpsFix: 3, gpsSats: 12,
  prearmOk: true, receivedAt: NOW - 200,
};

describe("preflight", () => {
  test("a healthy aircraft on the pad is a go", () => {
    const p = preflight(ready, ENV, NOW);
    expect(p.go).toBe(true);
    expect(p.checks.map((c) => c.name)).toEqual(["telemetry", "gps", "ekf", "prearm", "battery", "geofence"]);
  });

  test("no telemetry at all is a no-go that says so", () => {
    expect(preflight(null, ENV, NOW)).toEqual({ go: false, checks: [expect.objectContaining({ name: "telemetry", ok: false })] });
  });

  // Each failure alone flips the verdict, and is named — a no-go without a reason is
  // useless to whoever has to fix it.
  test.each([
    ["telemetry", { receivedAt: NOW - 5_000 }, /stale/],
    ["gps", { gpsFix: 2 }, /needs 3/],
    ["ekf", { ekfOk: false }, /no position estimate/],
    ["prearm", { prearmOk: false }, /refuse to arm/],
    ["prearm", { prearmOk: null }, /not reported/],
    ["battery", { batteryPct: 20 }, /20% \(reserve 20%\)/],
    ["battery", { batteryPct: null }, /not reported/],
    ["geofence", { lat: HOME.lat + 0.02 }, /fence 1000 m/],
  ] as const)("%s: %o", (name, patch, why) => {
    const p = preflight({ ...ready, ...patch } as TelemetrySample, ENV, NOW);
    expect(p.go).toBe(false);
    const failed = p.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.name)).toEqual([name]);
    expect(failed[0]!.detail).toMatch(why);
  });
});
