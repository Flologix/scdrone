import { describe, expect, test } from "vitest";
import { centroidOf, positionedUnits, unitsById, type Unit, type WorldState } from "./world.js";
import { ZERO } from "./vec3.js";

const mkUnit = (id: string, lat: number | null, lng: number | null): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: lat != null && lng != null ? { lat, lng } : null,
  altRelM: 0,
  velocity: ZERO,
  batteryPct: 100,
  armed: false,
  lastTelemetryAt: 1_000,
});

const world = (units: Unit[]): WorldState => ({ units, nowMs: 1_000 });

describe("unitsById", () => {
  test("selects the named units in the order requested", () => {
    const w = world([mkUnit("a", 45, -75), mkUnit("b", 46, -75), mkUnit("c", 47, -75)]);
    expect(unitsById(w, ["c", "a"]).map((u) => u.id)).toEqual(["c", "a"]);
  });

  test("throws naming the unknown id", () => {
    const w = world([mkUnit("a", 45, -75)]);
    expect(() => unitsById(w, ["a", "ghost"])).toThrowError(/unknown_unit: ghost/);
  });

  test("throws on a duplicate id in the request", () => {
    const w = world([mkUnit("a", 45, -75)]);
    expect(() => unitsById(w, ["a", "a"])).toThrowError(/duplicate_unit: a/);
  });

  test("returns an empty array for an empty request", () => {
    expect(unitsById(world([mkUnit("a", 45, -75)]), [])).toEqual([]);
  });

  test("carries velocity through lookup", () => {
    const u = { ...mkUnit("a", 45, -75), velocity: { e: 3, n: 4, u: 0 } };
    expect(unitsById(world([u]), ["a"])[0]!.velocity).toEqual({ e: 3, n: 4, u: 0 });
  });
});

describe("positionedUnits", () => {
  test("drops units with no known position", () => {
    const units = [mkUnit("a", 45, -75), mkUnit("b", null, null)];
    expect(positionedUnits(units).map((u) => u.id)).toEqual(["a"]);
  });

  test("flattens position onto the returned shape", () => {
    expect(positionedUnits([mkUnit("a", 45, -75)])).toEqual([{ id: "a", lat: 45, lng: -75 }]);
  });
});

describe("centroidOf", () => {
  test("of one point is that point", () => {
    expect(centroidOf([{ lat: 45, lng: -75 }])).toEqual({ lat: 45, lng: -75 });
  });

  test("of a symmetric pair is the midpoint", () => {
    expect(centroidOf([{ lat: 44, lng: -76 }, { lat: 46, lng: -74 }])).toEqual({
      lat: 45,
      lng: -75,
    });
  });

  test("throws on an empty list rather than returning NaN", () => {
    expect(() => centroidOf([])).toThrowError(/empty_centroid/);
  });
});
