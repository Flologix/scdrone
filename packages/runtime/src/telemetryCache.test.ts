import { beforeEach, describe, expect, test } from "vitest";
import { TelemetryCache } from "./telemetryCache.js";
import type { TelemetrySample } from "@scdrone/commands";

const sample = (lat: number, at: number): TelemetrySample => ({
  lat, lng: -75, altRelM: 10, altMslM: null, speedMps: null, velocityENU: null,
  headingDeg: null, batteryPct: 90, armed: true, mode: "GUIDED",
  ekfOk: true, gpsFix: null, gpsSats: null, prearmOk: null, receivedAt: at,
});

describe("TelemetryCache", () => {
  let cache: TelemetryCache;
  beforeEach(() => { cache = new TelemetryCache(); });

  test("returns null for a sysid never seen", () => {
    expect(cache.get(1)).toBeNull();
  });

  test("stores and returns the latest sample", () => {
    cache.put(1, sample(45, 100));
    expect(cache.get(1)!.lat).toBe(45);
  });

  test("a newer sample replaces an older one", () => {
    cache.put(1, sample(45, 100));
    cache.put(1, sample(46, 200));
    expect(cache.get(1)!.lat).toBe(46);
  });

  test("an out-of-order sample is discarded, not applied", () => {
    // UDP telemetry can arrive reordered. Applying a stale sample would teleport a
    // unit backwards on the map and, worse, feed a stale position to the planner.
    cache.put(1, sample(46, 200));
    cache.put(1, sample(45, 100));
    expect(cache.get(1)!.lat).toBe(46);
  });

  test("keeps sysids independent", () => {
    cache.put(1, sample(45, 100));
    cache.put(2, sample(46, 100));
    expect(cache.get(1)!.lat).toBe(45);
    expect(cache.get(2)!.lat).toBe(46);
  });

  test("reports a sample's age against a supplied clock", () => {
    cache.put(1, sample(45, 1_000));
    expect(cache.ageOf(1, 6_000)).toBe(5_000);
  });

  test("reports null age for an unseen sysid", () => {
    expect(cache.ageOf(9, 1_000)).toBeNull();
  });

  test("treats a sample older than the staleness window as absent", () => {
    cache.put(1, sample(45, 1_000));
    expect(cache.getFresh(1, 6_000, 10_000)).not.toBeNull();
    expect(cache.getFresh(1, 12_000, 10_000)).toBeNull();
  });

  test("lists the sysids it currently holds", () => {
    cache.put(2, sample(45, 1));
    cache.put(1, sample(45, 1));
    expect(cache.sysids().sort()).toEqual([1, 2]);
  });
});
