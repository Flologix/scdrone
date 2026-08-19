import { describe, expect, test } from "vitest";
import { inMarquee, nearestWithin, normaliseRect } from "./hitTest";

const pts = [
  { id: "a", x: 10, y: 10 },
  { id: "b", x: 50, y: 50 },
  { id: "c", x: 200, y: 200 },
];

describe("normaliseRect", () => {
  test("orders a rectangle dragged down-right", () => {
    expect(normaliseRect(10, 20, 100, 200)).toEqual({ x1: 10, y1: 20, x2: 100, y2: 200 });
  });

  test("orders a rectangle dragged up-left", () => {
    expect(normaliseRect(100, 200, 10, 20)).toEqual({ x1: 10, y1: 20, x2: 100, y2: 200 });
  });

  test("handles a zero-area drag", () => {
    expect(normaliseRect(5, 5, 5, 5)).toEqual({ x1: 5, y1: 5, x2: 5, y2: 5 });
  });
});

describe("inMarquee", () => {
  test("selects points inside the rectangle", () => {
    expect(inMarquee(pts, normaliseRect(0, 0, 100, 100))).toEqual(["a", "b"]);
  });

  test("selects nothing when the rectangle misses everything", () => {
    expect(inMarquee(pts, normaliseRect(300, 300, 400, 400))).toEqual([]);
  });

  test("includes a point exactly on the boundary", () => {
    expect(inMarquee(pts, normaliseRect(10, 10, 10, 10))).toEqual(["a"]);
  });

  test("works for a rectangle dragged in any direction", () => {
    expect(inMarquee(pts, normaliseRect(100, 100, 0, 0))).toEqual(["a", "b"]);
  });
});

describe("nearestWithin", () => {
  test("finds the closest point inside the radius", () => {
    expect(nearestWithin(pts, 12, 12, 20)).toBe("a");
  });

  test("returns null when nothing is close enough", () => {
    expect(nearestWithin(pts, 500, 500, 20)).toBeNull();
  });

  test("prefers the genuinely nearest, not the first in range", () => {
    const close = [{ id: "far", x: 18, y: 0 }, { id: "near", x: 2, y: 0 }];
    expect(nearestWithin(close, 0, 0, 20)).toBe("near");
  });

  test("uses radius inclusively", () => {
    expect(nearestWithin([{ id: "edge", x: 20, y: 0 }], 0, 0, 20)).toBe("edge");
  });

  test("returns null for an empty set", () => {
    expect(nearestWithin([], 0, 0, 20)).toBeNull();
  });
});
