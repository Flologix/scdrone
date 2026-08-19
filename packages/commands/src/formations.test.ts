import { describe, expect, test } from "vitest";
import {
  FORMATION_IDS,
  FORMATION_LABELS,
  normalizeFormationId,
  type FormationId,
} from "./formations.js";

describe("FORMATION_IDS", () => {
  test("every id has a display label", () => {
    for (const id of FORMATION_IDS) {
      expect(FORMATION_LABELS[id]).toBeTruthy();
    }
  });

  test("labels contain no ids not in the catalogue", () => {
    expect(Object.keys(FORMATION_LABELS).sort()).toEqual([...FORMATION_IDS].sort());
  });
});

describe("normalizeFormationId", () => {
  test("accepts canonical ids unchanged", () => {
    for (const id of FORMATION_IDS) {
      expect(normalizeFormationId(id)).toBe(id);
    }
  });

  test("is case- and whitespace-insensitive", () => {
    expect(normalizeFormationId("  WEDGE ")).toBe("wedge");
    expect(normalizeFormationId("Echelon_Left")).toBe("echelon_left");
  });

  test("resolves natural-language aliases", () => {
    const cases: Array<[string, FormationId]> = [
      ["line", "column"],
      ["stacked", "stack"],
      ["tower", "stack"],
      ["arrow", "v"],
      ["v formation", "v"],
      ["v-formation", "v"],
      ["arrowhead", "wedge"],
      ["diamond", "square"],
      ["grid", "square"],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeFormationId(input)).toBe(expected);
    }
  });

  test("returns null for unknown input rather than throwing", () => {
    expect(normalizeFormationId("banana")).toBeNull();
    expect(normalizeFormationId("")).toBeNull();
  });
});
