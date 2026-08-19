import { describe, expect, test } from "vitest";
import { closestApproach } from "./cpa.js";
import { vec3 } from "./vec3.js";

const still = vec3(0, 0, 0);

describe("stationary pairs", () => {
  test("two stationary units never close — CPA is now, at current range", () => {
    const r = closestApproach({ p: vec3(0, 0, 0), v: still }, { p: vec3(100, 0, 0), v: still });
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBeCloseTo(100, 9);
  });

  test("co-located stationary units are at zero range now", () => {
    const r = closestApproach({ p: vec3(0, 0, 0), v: still }, { p: vec3(0, 0, 0), v: still });
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBe(0);
  });
});

describe("closing pairs", () => {
  test("head-on closure predicts the meeting time and zero miss distance", () => {
    // 100 m apart, closing at 10 m/s combined → meet at t = 10 s.
    const a = { p: vec3(0, 0, 0), v: vec3(5, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-5, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });

  test("crossing tracks that intersect predict a collision", () => {
    // A runs east from the origin; B runs north from 100 m east, 100 m south. Both
    // reach (100, 0, 0) at t = 10 — the tracks genuinely intersect, so the miss
    // distance is zero. This is a different failure mode from a head-on: neither unit
    // ever sees the other closing along its own track.
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(100, -100, 0), v: vec3(0, 10, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });

  test("crossing tracks that miss predict the real miss distance", () => {
    // The same geometry with B's start shifted 20 m east, so the tracks no longer
    // intersect. Closest approach is 14.14 m at t = 11 — close enough to matter, far
    // enough that present separation (156 m) tells you nothing about it.
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(120, -100, 0), v: vec3(0, 10, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(11, 6);
    expect(r.distanceM).toBeCloseTo(14.142, 3);
  });

  test("the predicted miss is smaller than the current separation when closing", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(200, 10, 0), v: vec3(-10, 0, 0) };
    expect(closestApproach(a, b).distanceM).toBeLessThan(200);
  });
});

describe("diverging pairs", () => {
  test("units already separating have their CPA now, not in the past", () => {
    // They passed each other before t=0; the closest approach is behind them.
    const a = { p: vec3(0, 0, 0), v: vec3(-10, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(10, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBeCloseTo(100, 9);
  });
});

describe("vertical separation", () => {
  test("units on the same ground track but different altitudes never collide", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(100, 0, 50), v: vec3(-10, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(5, 6);
    expect(r.distanceM).toBeCloseTo(50, 6);
  });

  test("a climbing unit can conflict with a level one", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(0, 0, 5) };
    const b = { p: vec3(0, 0, 50), v: vec3(0, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });
});

describe("horizon", () => {
  test("a conflict beyond the horizon is reported at the horizon, not beyond it", () => {
    // Closing very slowly: unclamped CPA would be ~1000 s away.
    const a = { p: vec3(0, 0, 0), v: vec3(0.05, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-0.05, 0, 0) };
    const r = closestApproach(a, b, 60);
    expect(r.tSeconds).toBe(60);
    expect(r.distanceM).toBeCloseTo(94, 0);
  });

  test("a conflict inside the horizon is unaffected by it", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(5, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-5, 0, 0) };
    expect(closestApproach(a, b, 60).tSeconds).toBeCloseTo(10, 6);
  });
});

describe("symmetry", () => {
  test("the result does not depend on argument order", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(7, -3, 1) };
    const b = { p: vec3(80, 40, 10), v: vec3(-2, 6, -1) };
    const ab = closestApproach(a, b);
    const ba = closestApproach(b, a);
    expect(ba.tSeconds).toBeCloseTo(ab.tSeconds, 9);
    expect(ba.distanceM).toBeCloseTo(ab.distanceM, 9);
  });
});
