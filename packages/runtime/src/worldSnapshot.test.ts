import { describe, expect, test } from "vitest";
import { TelemetryCache } from "./telemetryCache.js";
import { buildWorldState } from "./worldSnapshot.js";
import type { TelemetrySample } from "./telemetry.js";
import type { UnitRecord } from "./registry.js";

const unit = (id: string, sysid: number): UnitRecord => ({
  id, name: `U${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});

const sample = (lat: number, at: number): TelemetrySample => ({
  lat, lng: -75, altRelM: 12, altMslM: null, speedMps: null,
  headingDeg: null, batteryPct: 77, armed: true, mode: "GUIDED",
  ekfOk: true, receivedAt: at,
});

describe("buildWorldState", () => {
  test("joins registry rows to live telemetry", () => {
    const cache = new TelemetryCache();
    cache.put(1, sample(45, 900));
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.nowMs).toBe(1_000);
    expect(w.units).toHaveLength(1);
    expect(w.units[0]!.position).toEqual({ lat: 45, lng: -75 });
    expect(w.units[0]!.batteryPct).toBe(77);
    expect(w.units[0]!.altRelM).toBe(12);
    expect(w.units[0]!.armed).toBe(true);
  });

  test("includes a unit with no telemetry, but with a null position", () => {
    // The unit exists and must be listed — a command naming it should fail with
    // "no_position", which is actionable, rather than "unknown_unit", which is wrong.
    const w = buildWorldState([unit("a", 1)], new TelemetryCache(), 1_000, 10_000);
    expect(w.units).toHaveLength(1);
    expect(w.units[0]!.position).toBeNull();
  });

  test("treats stale telemetry as no telemetry", () => {
    const cache = new TelemetryCache();
    cache.put(1, sample(45, 1_000));
    const w = buildWorldState([unit("a", 1)], cache, 20_000, 10_000);
    expect(w.units[0]!.position).toBeNull();
  });

  test("defaults battery to 0 when unknown so the reserve check errs safe", () => {
    const cache = new TelemetryCache();
    cache.put(1, { ...sample(45, 900), batteryPct: null });
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.units[0]!.batteryPct).toBe(0);
  });

  test("carries the registry's tier onto the world unit", () => {
    const u: UnitRecord = { ...unit("a", 1), tier: { tier: "intent", verbs: ["goto"] } };
    const w = buildWorldState([u], new TelemetryCache(), 1_000, 10_000);
    expect(w.units[0]!.tier).toEqual({ tier: "intent", verbs: ["goto"] });
  });

  test("preserves registry order", () => {
    const w = buildWorldState([unit("a", 1), unit("b", 2)], new TelemetryCache(), 1, 10_000);
    expect(w.units.map((u) => u.id)).toEqual(["a", "b"]);
  });
});
