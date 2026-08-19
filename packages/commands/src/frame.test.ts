import { describe, expect, test } from "vitest";
import { distanceMeters } from "./geodesy.js";
import { bodyToENU, frameAt, fromENU, toENU } from "./frame.js";
import { norm, sub, vec3 } from "./vec3.js";

const ORIGIN = { lat: -35.363262, lng: 149.165237, altM: 584 };
const f = frameAt(ORIGIN);

describe("frameAt", () => {
  test("carries its origin", () => {
    expect(f.origin).toEqual(ORIGIN);
  });

  test("defaults altitude to zero when omitted", () => {
    expect(frameAt({ lat: 45, lng: -75 }).origin.altM).toBe(0);
  });
});

describe("toENU", () => {
  test("the origin maps to the zero vector", () => {
    expect(norm(toENU(f, ORIGIN))).toBeCloseTo(0, 9);
  });

  test("north of the origin is positive n, zero e", () => {
    const p = toENU(f, { lat: ORIGIN.lat + 0.001, lng: ORIGIN.lng, altM: ORIGIN.altM });
    expect(p.n).toBeGreaterThan(0);
    expect(p.e).toBeCloseTo(0, 6);
    expect(p.u).toBeCloseTo(0, 6);
  });

  test("east of the origin is positive e, zero n", () => {
    const p = toENU(f, { lat: ORIGIN.lat, lng: ORIGIN.lng + 0.001, altM: ORIGIN.altM });
    expect(p.e).toBeGreaterThan(0);
    expect(p.n).toBeCloseTo(0, 6);
  });

  test("above the origin is positive u", () => {
    expect(toENU(f, { ...ORIGIN, altM: ORIGIN.altM + 25 }).u).toBe(25);
  });

  test("treats a missing altitude as the frame's own", () => {
    expect(toENU(f, { lat: ORIGIN.lat, lng: ORIGIN.lng }).u).toBe(0);
  });
});

describe("fromENU", () => {
  test("the zero vector maps back to the origin", () => {
    const g = fromENU(f, vec3(0, 0, 0));
    expect(g.lat).toBeCloseTo(ORIGIN.lat, 9);
    expect(g.lng).toBeCloseTo(ORIGIN.lng, 9);
    expect(g.altM).toBe(ORIGIN.altM);
  });

  test("round-trips a geodetic point to sub-millimetre", () => {
    const pt = { lat: ORIGIN.lat + 0.004, lng: ORIGIN.lng - 0.006, altM: 600 };
    const back = fromENU(f, toENU(f, pt));
    expect(distanceMeters(pt.lat, pt.lng, back.lat, back.lng)).toBeLessThan(0.001);
    expect(back.altM).toBeCloseTo(pt.altM, 9);
  });

  test("round-trips a vector exactly", () => {
    const v = vec3(123.4, -567.8, 90.1);
    expect(norm(sub(toENU(f, fromENU(f, v)), v))).toBeLessThan(0.001);
  });
});

describe("tangent-plane accuracy", () => {
  test("agrees with spherical distance to better than 0.5 m at 5 km", () => {
    // The frame is a linearisation — that is the point, it is what makes the vectors
    // composable. This pins how much accuracy that costs at operational range.
    const far = { lat: ORIGIN.lat + 0.045, lng: ORIGIN.lng, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, far.lat, far.lng);
    expect(Math.abs(norm(toENU(f, far)) - spherical)).toBeLessThan(0.5);
    expect(spherical).toBeGreaterThan(4_500);
  });

  test("agrees to better than 0.05 m at formation scale (100 m)", () => {
    const near = { lat: ORIGIN.lat + 0.0009, lng: ORIGIN.lng, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, near.lat, near.lng);
    expect(Math.abs(norm(toENU(f, near)) - spherical)).toBeLessThan(0.05);
  });

  test("east-west distance accounts for latitude convergence", () => {
    // A degree of longitude is shorter away from the equator. Without the cos(lat)
    // factor this would be out by roughly 18% at 35 degrees.
    const east = { lat: ORIGIN.lat, lng: ORIGIN.lng + 0.01, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, east.lat, east.lng);
    expect(Math.abs(norm(toENU(f, east)) - spherical)).toBeLessThan(0.5);
  });
});

describe("bodyToENU", () => {
  test("with yaw 0, forward is north and right is east", () => {
    const p = bodyToENU(0, vec3(10, 5, 2)); // body: e = right, n = forward, u = up
    expect(p.n).toBeCloseTo(5, 9);
    expect(p.e).toBeCloseTo(10, 9);
    expect(p.u).toBe(2);
  });

  test("with yaw 90, forward points east", () => {
    const p = bodyToENU(90, vec3(0, 10, 0));
    expect(p.e).toBeCloseTo(10, 6);
    expect(p.n).toBeCloseTo(0, 6);
  });

  test("with yaw 90, right points south", () => {
    const p = bodyToENU(90, vec3(10, 0, 0));
    expect(p.n).toBeCloseTo(-10, 6);
    expect(p.e).toBeCloseTo(0, 6);
  });

  test("rotation preserves length", () => {
    const v = vec3(3, 4, 12);
    for (const yaw of [0, 37, 90, 180, 271, 359]) {
      expect(norm(bodyToENU(yaw, v))).toBeCloseTo(13, 9);
    }
  });

  test("leaves the vertical component untouched", () => {
    expect(bodyToENU(137, vec3(1, 2, 42)).u).toBe(42);
  });

  test("a full turn returns the vector unchanged", () => {
    const v = vec3(7, -3, 5);
    const back = bodyToENU(360, v);
    expect(norm(sub(back, v))).toBeLessThan(1e-9);
  });
});
