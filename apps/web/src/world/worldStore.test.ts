import { describe, expect, test } from "vitest";
import { WorldStore } from "./worldStore";

const sample = (lat: number, lng: number, at: number, vel = { e: 0, n: 0, u: 0 }) => ({
  lat, lng, altRelM: 20, altMslM: null, speedMps: null, headingDeg: null,
  batteryPct: 90, armed: true, mode: "GUIDED", ekfOk: true, gpsFix: null, gpsSats: null, prearmOk: null,
  velocityENU: vel, receivedAt: at,
});

describe("ingest", () => {
  test("stores a unit by sysid", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.get(1)!.lat).toBe(45);
  });

  test("a newer sample replaces an older one", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    s.ingest(1, sample(46, -75, 2_000));
    expect(s.get(1)!.lat).toBe(46);
  });

  test("an out-of-order sample is discarded", () => {
    const s = new WorldStore();
    s.ingest(1, sample(46, -75, 2_000));
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.get(1)!.lat).toBe(46);
  });

  test("keeps sysids independent", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    s.ingest(2, sample(46, -75, 1_000));
    expect(s.sysids().sort()).toEqual([1, 2]);
  });
});

describe("dead reckoning", () => {
  test("at the sample instant, the rendered position is the reported one", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const p = s.renderPosition(1, 1_000)!;
    expect(p.lat).toBeCloseTo(45, 9);
    expect(p.lng).toBeCloseTo(-75, 9);
  });

  test("advances the position along the velocity vector", () => {
    // 10 m/s east for 1 s ≈ 10 m of easting.
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const p = s.renderPosition(1, 2_000)!;
    expect(p.lng).toBeGreaterThan(-75);
    // ~10 m at latitude 45 is ~1.27e-4 degrees of longitude.
    expect(p.lng - -75).toBeCloseTo(1.27e-4, 5);
    expect(p.lat).toBeCloseTo(45, 9);
  });

  test("advances north for a northward velocity", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 0, n: 10, u: 0 }));
    const p = s.renderPosition(1, 2_000)!;
    expect(p.lat).toBeGreaterThan(45);
    expect(p.lng).toBeCloseTo(-75, 9);
  });

  test("a stationary unit does not drift", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    const p = s.renderPosition(1, 5_000)!;
    expect(p.lat).toBe(45);
    expect(p.lng).toBe(-75);
  });

  test("stops extrapolating past the reckoning limit", () => {
    // Beyond the limit the aircraft may have turned, stopped, or landed. Continuing to
    // fly a phantom across the map is worse than freezing it where it was last seen.
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const atLimit = s.renderPosition(1, 1_000 + 2_000)!;
    const wayPast = s.renderPosition(1, 1_000 + 60_000)!;
    expect(wayPast.lng).toBeCloseTo(atLimit.lng, 9);
  });

  test("returns null for a sysid never seen", () => {
    expect(new WorldStore().renderPosition(9, 1_000)).toBeNull();
  });
});

describe("staleness", () => {
  test("reports the age of a sample", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.ageOf(1, 6_000)).toBe(5_000);
  });

  test("marks a unit stale past the threshold", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.isStale(1, 5_000)).toBe(false);
    expect(s.isStale(1, 30_000)).toBe(true);
  });
});
