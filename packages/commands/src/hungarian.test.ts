import { describe, expect, test } from "vitest";
import { hungarian } from "./hungarian.js";

/** Total cost of an assignment, for asserting optimality. */
const costOf = (matrix: number[][], assign: number[]): number =>
  assign.reduce((sum, j, i) => (j >= 0 ? sum + matrix[i]![j]! : sum), 0);

describe("hungarian", () => {
  test("handles the empty matrix", () => {
    expect(hungarian([])).toEqual([]);
  });

  test("assigns a 1x1 matrix", () => {
    expect(hungarian([[5]])).toEqual([0]);
  });

  test("picks the cheap diagonal over the expensive one", () => {
    const m = [
      [1, 9],
      [9, 1],
    ];
    expect(hungarian(m)).toEqual([0, 1]);
  });

  test("picks the anti-diagonal when it is cheaper", () => {
    const m = [
      [9, 1],
      [1, 9],
    ];
    expect(hungarian(m)).toEqual([1, 0]);
  });

  test("finds the true minimum, not the greedy choice", () => {
    // Greedy takes row 0 → col 0 (cost 1), forcing row 1 → col 1 (cost 100): total 101.
    // Optimal is row 0 → col 1 (2) and row 1 → col 0 (3): total 5.
    const m = [
      [1, 2],
      [3, 100],
    ];
    const assign = hungarian(m);
    expect(costOf(m, assign)).toBe(5);
  });

  test("assigns every row uniquely in a square matrix", () => {
    const m = [
      [4, 1, 3],
      [2, 0, 5],
      [3, 2, 2],
    ];
    const assign = hungarian(m);
    expect(assign).toHaveLength(3);
    expect(new Set(assign).size).toBe(3);
    expect(costOf(m, assign)).toBe(5);
  });

  test("handles more columns than rows", () => {
    const m = [
      [1, 2, 3],
      [4, 5, 6],
    ];
    const assign = hungarian(m);
    expect(assign).toHaveLength(2);
    expect(new Set(assign).size).toBe(2);
  });

  test("is stable across repeated calls", () => {
    const m = [
      [4, 1, 3],
      [2, 0, 5],
      [3, 2, 2],
    ];
    expect(hungarian(m)).toEqual(hungarian(m));
  });
});
