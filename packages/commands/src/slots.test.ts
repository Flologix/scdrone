import { describe, expect, test } from "vitest";
import { assignNearestSlots, assignSlotIndices, type PositionedUnit } from "./slots.js";
import type { LatLng } from "./types.js";

const at = (lat: number, lng: number): LatLng => ({ lat, lng });
const unit = (id: string, lat: number, lng: number): PositionedUnit => ({ id, lat, lng });

describe("assignSlotIndices", () => {
  test("returns an empty array for no units", () => {
    expect(assignSlotIndices([], [at(45, -75)])).toEqual([]);
  });

  test("returns -1 for every unit when there are no slots", () => {
    expect(assignSlotIndices([at(45, -75), at(46, -75)], [])).toEqual([-1, -1]);
  });

  test("assigns each unit to its own slot", () => {
    const units = [at(45.0, -75.0), at(45.1, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    expect(assignSlotIndices(units, slots)).toEqual([0, 1]);
  });

  test("does not cross paths — the defining property", () => {
    // Two units in a row, two slots in the same order. A greedy solver that processes
    // unit A first could send it to the far slot; min-sum never does.
    const units = [at(45.0, -75.0), at(45.0, -74.9)];
    const slots = [at(45.0, -74.9), at(45.0, -75.0)];
    expect(assignSlotIndices(units, slots)).toEqual([1, 0]);
  });

  test("leaves surplus units unassigned when slots run out", () => {
    const units = [at(45.0, -75.0), at(45.1, -75.0), at(45.2, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    const idx = assignSlotIndices(units, slots);
    expect(idx).toHaveLength(3);
    expect(idx.filter((j) => j >= 0)).toHaveLength(2);
    expect(idx.filter((j) => j === -1)).toHaveLength(1);
  });

  test("never assigns two units to the same slot", () => {
    const units = [at(45.0, -75.0), at(45.0, -75.0), at(45.0, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0), at(45.2, -75.0)];
    const idx = assignSlotIndices(units, slots);
    expect(new Set(idx).size).toBe(3);
  });
});

describe("assignNearestSlots", () => {
  test("returns one entry per unit, in input order", () => {
    const units = [unit("a", 45.0, -75.0), unit("b", 45.1, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    const out = assignNearestSlots(units, slots);
    expect(out.map((u) => u.id)).toEqual(["a", "b"]);
  });

  test("moves each unit onto its assigned slot", () => {
    const units = [unit("a", 45.0, -75.0)];
    const slots = [at(45.5, -74.5)];
    const out = assignNearestSlots(units, slots);
    expect(out[0]).toEqual({ id: "a", lat: 45.5, lng: -74.5 });
  });

  test("leaves surplus units at their current position", () => {
    const units = [unit("a", 45.0, -75.0), unit("b", 46.0, -74.0)];
    const slots = [at(45.0, -75.0)];
    const out = assignNearestSlots(units, slots);
    const b = out.find((u) => u.id === "b");
    expect(b).toEqual({ id: "b", lat: 46.0, lng: -74.0 });
  });

  test("handles the empty unit list", () => {
    expect(assignNearestSlots([], [at(45, -75)])).toEqual([]);
  });
});

describe("non-crossing guarantee", () => {
  /** Do segments p1→p2 and p3→p4 properly cross? */
  function segmentsCross(p1: LatLng, p2: LatLng, p3: LatLng, p4: LatLng): boolean {
    const side = (a: LatLng, b: LatLng, c: LatLng) =>
      (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng);
    const d1 = side(p3, p4, p1);
    const d2 = side(p3, p4, p2);
    const d3 = side(p1, p2, p3);
    const d4 = side(p1, p2, p4);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }

  test("assignment paths never cross, over 2000 deterministic configurations", () => {
    // A safety property, not a nicety: crossing transition paths mean two aircraft
    // trade places through the same airspace. It holds only because the cost matrix
    // uses true distance — with squared distance this same sweep yields 592 crossings.
    let crossings = 0;
    for (let t = 0; t < 2000; t++) {
      const n = 2 + (t % 8);
      const units = Array.from({ length: n }, (_, i) =>
        at(45 + ((t * 37 + i * 61) % 1000) / 100000, -75 + ((t * 17 + i * 43) % 1000) / 100000));
      const slots = Array.from({ length: n }, (_, i) =>
        at(45 + ((t * 23 + i * 71) % 1000) / 100000, -75 + ((t * 53 + i * 29) % 1000) / 100000));
      const idx = assignSlotIndices(units, slots);
      for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          if (idx[a]! < 0 || idx[b]! < 0) continue;
          if (segmentsCross(units[a]!, slots[idx[a]!]!, units[b]!, slots[idx[b]!]!)) crossings++;
        }
      }
    }
    expect(crossings).toBe(0);
  });
});
