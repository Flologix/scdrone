import { describe, expect, test } from "vitest";
import { add, cross, dot, norm, scale, sub, vec3, ZERO, type Vec3 } from "./vec3.js";

const v = (e: number, n: number, u: number): Vec3 => vec3(e, n, u);

describe("construction", () => {
  test("vec3 builds a point", () => {
    expect(v(1, 2, 3)).toEqual({ e: 1, n: 2, u: 3 });
  });

  test("ZERO is the origin", () => {
    expect(ZERO).toEqual({ e: 0, n: 0, u: 0 });
  });
});

describe("arithmetic", () => {
  test("add is componentwise", () => {
    expect(add(v(1, 2, 3), v(10, 20, 30))).toEqual({ e: 11, n: 22, u: 33 });
  });

  test("sub is componentwise", () => {
    expect(sub(v(10, 20, 30), v(1, 2, 3))).toEqual({ e: 9, n: 18, u: 27 });
  });

  test("scale multiplies every component", () => {
    expect(scale(v(1, -2, 3), 2)).toEqual({ e: 2, n: -4, u: 6 });
  });

  test("add and sub are inverses", () => {
    const a = v(3, -7, 11);
    const b = v(-2, 5, 0.5);
    expect(sub(add(a, b), b)).toEqual(a);
  });

  test("scaling by zero gives the origin", () => {
    expect(scale(v(9, 9, 9), 0)).toEqual(ZERO);
  });
});

describe("dot", () => {
  test("of orthogonal axes is zero", () => {
    expect(dot(v(1, 0, 0), v(0, 1, 0))).toBe(0);
    expect(dot(v(0, 1, 0), v(0, 0, 1))).toBe(0);
  });

  test("of a vector with itself is its squared length", () => {
    expect(dot(v(3, 4, 0), v(3, 4, 0))).toBe(25);
  });

  test("is negative for opposing vectors", () => {
    expect(dot(v(1, 0, 0), v(-1, 0, 0))).toBe(-1);
  });
});

describe("norm", () => {
  test("of a 3-4-5 triangle", () => {
    expect(norm(v(3, 4, 0))).toBe(5);
  });

  test("includes the vertical component", () => {
    // 3-4-12 → 13
    expect(norm(v(3, 4, 12))).toBe(13);
  });

  test("of the origin is zero", () => {
    expect(norm(ZERO)).toBe(0);
  });

  test("is unaffected by direction", () => {
    expect(norm(v(-3, -4, 0))).toBe(5);
  });
});

describe("cross", () => {
  test("east × north is up — the frame is right-handed", () => {
    expect(cross(v(1, 0, 0), v(0, 1, 0))).toEqual({ e: 0, n: 0, u: 1 });
  });

  test("of parallel vectors is the origin", () => {
    expect(cross(v(2, 4, 6), v(1, 2, 3))).toEqual(ZERO);
  });

  test("anticommutes", () => {
    const a = v(1, 2, 3);
    const b = v(4, 5, 6);
    expect(cross(a, b)).toEqual(scale(cross(b, a), -1));
  });
});

describe("signed zero", () => {
  test("vec3 normalises -0 to 0", () => {
    // JS arithmetic produces -0 readily (`-0 * 20`, `0 * -1`), and -0 is not
    // Object.is-equal to 0 — so it silently fails strict comparisons while being
    // invisible in any printed output.
    const v = vec3(-0, -0 * 20, 0 * -1);
    expect(Object.is(v.e, 0)).toBe(true);
    expect(Object.is(v.n, 0)).toBe(true);
    expect(Object.is(v.u, 0)).toBe(true);
    expect(v).toEqual({ e: 0, n: 0, u: 0 });
  });

  test("normalising does not disturb ordinary values", () => {
    for (const x of [1.5, -2.5, 1e-15, -1e300, 0.1 + 0.2, Math.PI]) {
      expect(vec3(x, x, x).e).toBe(x);
    }
  });
});

describe("purity", () => {
  test("operations never mutate their inputs", () => {
    const a = v(1, 2, 3);
    const b = v(4, 5, 6);
    add(a, b); sub(a, b); scale(a, 5); cross(a, b);
    expect(a).toEqual({ e: 1, n: 2, u: 3 });
    expect(b).toEqual({ e: 4, n: 5, u: 6 });
  });
});
