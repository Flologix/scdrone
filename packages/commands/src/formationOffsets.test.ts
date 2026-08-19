import { describe, expect, test } from "vitest";
import { FORMATION_IDS } from "./formations.js";
import { formationOffsets } from "./formationOffsets.js";
import { norm } from "./vec3.js";

describe("contract shared by every formation", () => {
  test("returns exactly `count` offsets", () => {
    for (const id of FORMATION_IDS) {
      for (const count of [1, 2, 3, 5, 9]) {
        expect(formationOffsets(id, count, 20, 7)).toHaveLength(count);
      }
    }
  });

  test("returns nothing for count <= 0", () => {
    for (const id of FORMATION_IDS) {
      expect(formationOffsets(id, 0, 20, 7)).toEqual([]);
      expect(formationOffsets(id, -3, 20, 7)).toEqual([]);
    }
  });

  test("produces finite components", () => {
    for (const id of FORMATION_IDS) {
      for (const o of formationOffsets(id, 6, 25, 7)) {
        expect(Number.isFinite(o.e)).toBe(true);
        expect(Number.isFinite(o.n)).toBe(true);
        expect(Number.isFinite(o.u)).toBe(true);
      }
    }
  });

  test("scales with spacing", () => {
    for (const id of FORMATION_IDS) {
      if (id === "scattered") continue; // seeded jitter, asserted separately
      const tight = Math.max(...formationOffsets(id, 6, 10, 7).map(norm));
      const wide = Math.max(...formationOffsets(id, 6, 20, 7).map(norm));
      if (tight < 0.001) continue;
      expect(wide / tight).toBeCloseTo(2, 1);
    }
  });
});

describe("the eight level formations stay level", () => {
  test("every offset has zero vertical component", () => {
    for (const id of FORMATION_IDS) {
      if (id === "stack") continue;
      for (const o of formationOffsets(id, 6, 20, 7)) expect(o.u).toBe(0);
    }
  });
});

describe("body-frame axes", () => {
  test("column trails backwards along the forward axis", () => {
    const o = formationOffsets("column", 3, 20, 0);
    expect(o[0]).toEqual({ e: 0, n: 0, u: 0 });
    expect(o[1]!.n).toBeCloseTo(-20, 9);
    expect(o[2]!.n).toBeCloseTo(-40, 9);
    expect(o[1]!.e).toBe(0);
  });

  test("sweep spreads along the right axis, centred", () => {
    const o = formationOffsets("sweep", 3, 20, 0);
    expect(o[0]!.e).toBeCloseTo(-20, 9);
    expect(o[1]!.e).toBeCloseTo(0, 9);
    expect(o[2]!.e).toBeCloseTo(20, 9);
    expect(o.every((x) => x.n === 0)).toBe(true);
  });

  test("echelon_left steps back and to the left", () => {
    const o = formationOffsets("echelon_left", 2, 20, 0);
    expect(o[1]!.n).toBeLessThan(0);
    expect(o[1]!.e).toBeLessThan(0);
  });

  test("echelon_right mirrors it", () => {
    const l = formationOffsets("echelon_left", 4, 20, 0);
    const r = formationOffsets("echelon_right", 4, 20, 0);
    for (let i = 0; i < 4; i++) {
      expect(r[i]!.e).toBeCloseTo(-l[i]!.e, 9);
      expect(r[i]!.n).toBeCloseTo(l[i]!.n, 9);
    }
  });
});

describe("stack — the formation that needs the third dimension", () => {
  test("separates purely vertically", () => {
    for (const x of formationOffsets("stack", 4, 15, 0)) {
      expect(x.e).toBe(0);
      expect(x.n).toBe(0);
    }
  });

  test("places the first unit at the base and climbs by spacing", () => {
    expect(formationOffsets("stack", 4, 15, 0).map((x) => x.u)).toEqual([0, 15, 30, 45]);
  });

  test("a single unit sits at the origin", () => {
    expect(formationOffsets("stack", 1, 15, 0)).toEqual([{ e: 0, n: 0, u: 0 }]);
  });
});

describe("scattered", () => {
  test("is deterministic for a given seed", () => {
    expect(formationOffsets("scattered", 5, 20, 42)).toEqual(
      formationOffsets("scattered", 5, 20, 42),
    );
  });

  test("differs between seeds", () => {
    expect(formationOffsets("scattered", 5, 20, 42)).not.toEqual(
      formationOffsets("scattered", 5, 20, 43),
    );
  });
});
