import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing, movePoint, offsetMeters } from "./geodesy.js";

// Reference point: Ottawa city hall, chosen because it is far from the equator,
// the prime meridian, and the poles — so a sign error in any term shows up.
const REF = { lat: 45.4215, lng: -75.6972 };

describe("distanceMeters", () => {
  test("is zero for identical points", () => {
    expect(distanceMeters(REF.lat, REF.lng, REF.lat, REF.lng)).toBe(0);
  });

  test("matches a known one-degree-of-latitude distance", () => {
    // One degree of latitude is ~111.19 km on a sphere of radius 6371 km.
    const d = distanceMeters(45, 0, 46, 0);
    expect(d).toBeGreaterThan(111_000);
    expect(d).toBeLessThan(111_400);
  });

  test("is symmetric", () => {
    const ab = distanceMeters(45, -75, 46, -74);
    const ba = distanceMeters(46, -74, 45, -75);
    expect(ab).toBeCloseTo(ba, 6);
  });
});

describe("getBearing", () => {
  test("due north is 0", () => {
    expect(getBearing(45, -75, 46, -75)).toBeCloseTo(0, 4);
  });

  test("due east is 90 at formation scale", () => {
    // ~79 m baseline — the scale this library actually operates at.
    expect(getBearing(45, -75, 45, -74.999)).toBeCloseTo(90, 2);
  });

  test("due south is 180", () => {
    expect(getBearing(46, -75, 45, -75)).toBeCloseTo(180, 4);
  });

  test("due west is 270 at formation scale", () => {
    expect(getBearing(45, -74.999, 45, -75)).toBeCloseTo(270, 2);
  });

  test("a parallel is not a great circle away from the equator", () => {
    // Heading to a point due east on the same parallel, the great-circle path bows
    // poleward, so the INITIAL bearing is under 90. This is correct spherical geometry,
    // not an error — at a 78.7 km baseline the deviation is ~0.354 degrees. Asserted
    // explicitly so the behaviour is documented rather than rediscovered as a bug.
    expect(getBearing(45, -75, 45, -74)).toBeCloseTo(89.6464, 3);
    // The clincher: at the equator the parallel IS a great circle, so it is exactly 90.
    expect(getBearing(0, -75, 0, -74)).toBeCloseTo(90, 9);
  });

  test("never returns a negative bearing", () => {
    for (let deg = 0; deg < 360; deg += 15) {
      const [lat, lng] = movePoint(REF.lat, REF.lng, deg, 500);
      const b = getBearing(REF.lat, REF.lng, lat, lng);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(360);
    }
  });
});

describe("movePoint", () => {
  test("moving 100 m then measuring gives back 100 m", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 42, 100);
    expect(distanceMeters(REF.lat, REF.lng, lat, lng)).toBeCloseTo(100, 3);
  });

  test("round-trips: move out and back returns to origin", () => {
    const [lat1, lng1] = movePoint(REF.lat, REF.lng, 30, 250);
    const [lat2, lng2] = movePoint(lat1, lng1, 210, 250);
    expect(distanceMeters(REF.lat, REF.lng, lat2, lng2)).toBeLessThan(0.01);
  });

  test("preserves the bearing it was given", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 137, 800);
    expect(getBearing(REF.lat, REF.lng, lat, lng)).toBeCloseTo(137, 2);
  });

  test("zero distance is a no-op", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 90, 0);
    expect(lat).toBeCloseTo(REF.lat, 9);
    expect(lng).toBeCloseTo(REF.lng, 9);
  });
});

describe("offsetMeters", () => {
  test("north offset increases latitude only", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 100, 0);
    expect(lat).toBeGreaterThan(REF.lat);
    expect(lng).toBeCloseTo(REF.lng, 6);
  });

  test("east offset increases longitude only", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 0, 100);
    expect(lng).toBeGreaterThan(REF.lng);
    expect(lat).toBeCloseTo(REF.lat, 6);
  });

  test("north+east lands at the expected diagonal distance", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 30, 40);
    // 3-4-5 triangle: 50 m.
    expect(distanceMeters(REF.lat, REF.lng, lat, lng)).toBeCloseTo(50, 1);
  });
});
