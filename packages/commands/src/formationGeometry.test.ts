import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing } from "./geodesy.js";
import { FORMATION_IDS } from "./formations.js";
import { DEFAULT_SPACING_M, getFormationPositions } from "./formationGeometry.js";

const C = { lat: 45.4215, lng: -75.6972 };

/** Distance of every returned slot from the formation centre. */
const radii = (pts: ReadonlyArray<readonly [number, number]>): number[] =>
  pts.map(([lat, lng]) => distanceMeters(C.lat, C.lng, lat, lng));

describe("contract shared by every formation", () => {
  test("returns exactly `count` slots", () => {
    for (const id of FORMATION_IDS) {
      for (const count of [1, 2, 3, 5, 9]) {
        expect(getFormationPositions(C.lat, C.lng, id, count, 0, 20, 7)).toHaveLength(count);
      }
    }
  });

  test("returns an empty array for count <= 0", () => {
    for (const id of FORMATION_IDS) {
      expect(getFormationPositions(C.lat, C.lng, id, 0, 0, 20, 7)).toEqual([]);
      expect(getFormationPositions(C.lat, C.lng, id, -3, 0, 20, 7)).toEqual([]);
    }
  });

  test("produces finite coordinates", () => {
    for (const id of FORMATION_IDS) {
      for (const [lat, lng] of getFormationPositions(C.lat, C.lng, id, 6, 137, 25, 7)) {
        expect(Number.isFinite(lat)).toBe(true);
        expect(Number.isFinite(lng)).toBe(true);
      }
    }
  });

  test("scales with spacing: doubling spacing roughly doubles the spread", () => {
    for (const id of FORMATION_IDS) {
      if (id === "scattered") continue; // seeded jitter, asserted separately
      const tight = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 10, 7));
      const wide = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 20, 7));
      const tightMax = Math.max(...tight);
      const wideMax = Math.max(...wide);
      if (tightMax < 0.001) continue; // single-slot degenerate case
      expect(wideMax / tightMax).toBeCloseTo(2, 1);
    }
  });

  test("rotating by bearing preserves every slot's distance from centre", () => {
    for (const id of FORMATION_IDS) {
      const north = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 20, 7)).sort((a, b) => a - b);
      const east = radii(getFormationPositions(C.lat, C.lng, id, 6, 90, 20, 7)).sort((a, b) => a - b);
      for (let i = 0; i < north.length; i++) {
        expect(east[i]!).toBeCloseTo(north[i]!, 1);
      }
    }
  });
});

describe("column", () => {
  test("trails directly behind the leader along the reciprocal bearing", () => {
    const pts = getFormationPositions(C.lat, C.lng, "column", 3, 0, 20);
    // Leader sits on the centre.
    expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(0, 3);
    // Followers are due south (behind a north-facing formation) at 20 m intervals.
    expect(distanceMeters(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(20, 1);
    expect(distanceMeters(C.lat, C.lng, pts[2]![0], pts[2]![1])).toBeCloseTo(40, 1);
    expect(getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(180, 1);
  });

  test("follows the bearing it is given", () => {
    const pts = getFormationPositions(C.lat, C.lng, "column", 2, 90, 20);
    // Facing east, the follower trails to the west.
    expect(getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(270, 1);
  });
});

describe("sweep", () => {
  test("is a centred line abreast, perpendicular to bearing", () => {
    const pts = getFormationPositions(C.lat, C.lng, "sweep", 3, 0, 20);
    // Middle slot is on the centre; outer slots are due east and due west.
    expect(distanceMeters(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(0, 3);
    expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(20, 1);
    expect(getBearing(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(270, 1);
    expect(getBearing(C.lat, C.lng, pts[2]![0], pts[2]![1])).toBeCloseTo(90, 1);
  });
});

describe("v and wedge", () => {
  test("place the leader at the centre", () => {
    for (const id of ["v", "wedge"] as const) {
      const pts = getFormationPositions(C.lat, C.lng, id, 5, 0, 20);
      expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(0, 3);
    }
  });

  test("alternate wingmen left and right of the axis", () => {
    const pts = getFormationPositions(C.lat, C.lng, "v", 3, 0, 20);
    const b1 = getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1]);
    const b2 = getBearing(C.lat, C.lng, pts[2]![0], pts[2]![1]);
    // One wingman is behind-left (bearing 180-270), the other behind-right (90-180).
    expect(b1).toBeGreaterThan(180);
    expect(b2).toBeLessThan(180);
    expect(b2).toBeGreaterThan(90);
  });

  test("wedge is shallower than v at the same spacing", () => {
    const v = radii(getFormationPositions(C.lat, C.lng, "v", 5, 0, 20));
    const wedge = radii(getFormationPositions(C.lat, C.lng, "wedge", 5, 0, 20));
    expect(Math.max(...wedge)).toBeLessThan(Math.max(...v));
  });
});

describe("echelon", () => {
  test("left and right mirror each other", () => {
    const left = radii(getFormationPositions(C.lat, C.lng, "echelon_left", 4, 0, 20));
    const right = radii(getFormationPositions(C.lat, C.lng, "echelon_right", 4, 0, 20));
    for (let i = 0; i < left.length; i++) {
      expect(right[i]!).toBeCloseTo(left[i]!, 3);
    }
  });

  test("steps diagonally back on the correct side", () => {
    const l = getFormationPositions(C.lat, C.lng, "echelon_left", 2, 0, 20);
    const r = getFormationPositions(C.lat, C.lng, "echelon_right", 2, 0, 20);
    expect(getBearing(C.lat, C.lng, l[1]![0], l[1]![1])).toBeCloseTo(225, 1);
    expect(getBearing(C.lat, C.lng, r[1]![0], r[1]![1])).toBeCloseTo(135, 1);
  });
});

describe("square", () => {
  test("packs into a grid with ceil(sqrt(n)) columns", () => {
    const pts = getFormationPositions(C.lat, C.lng, "square", 9, 0, 20);
    const lats = new Set(pts.map(([lat]) => lat.toFixed(6)));
    expect(lats.size).toBe(3); // three distinct rows
  });

  test("is centred on the formation point", () => {
    const pts = getFormationPositions(C.lat, C.lng, "square", 4, 0, 20);
    const meanLat = pts.reduce((s, [lat]) => s + lat, 0) / pts.length;
    const meanLng = pts.reduce((s, [, lng]) => s + lng, 0) / pts.length;
    expect(distanceMeters(C.lat, C.lng, meanLat, meanLng)).toBeLessThan(1);
  });
});

describe("scattered", () => {
  test("is deterministic for a given seed", () => {
    const a = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    const b = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    expect(a).toEqual(b);
  });

  test("differs between seeds", () => {
    const a = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    const b = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 43);
    expect(a).not.toEqual(b);
  });

  test("keeps every slot within twice the spacing of centre", () => {
    for (const r of radii(getFormationPositions(C.lat, C.lng, "scattered", 8, 0, 20, 42))) {
      expect(r).toBeLessThanOrEqual(40.001);
    }
  });
});

describe("DEFAULT_SPACING_M", () => {
  test("is used when spacing is omitted", () => {
    const explicit = getFormationPositions(C.lat, C.lng, "column", 2, 0, DEFAULT_SPACING_M);
    const implicit = getFormationPositions(C.lat, C.lng, "column", 2, 0);
    expect(implicit).toEqual(explicit);
  });
});
