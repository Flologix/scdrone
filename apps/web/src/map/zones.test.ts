import { describe, expect, it } from "vitest";
import { pointInPolygon, zoneAt } from "./zones";

const square = (lat: number, lng: number, d: number) => [
  { lat, lng }, { lat, lng: lng + d }, { lat: lat + d, lng: lng + d }, { lat: lat + d, lng },
];

describe("zones under the pointer", () => {
  it("tells inside from outside, including in a concave zone's notch", () => {
    const u = [
      { lat: 0, lng: 0 }, { lat: 0, lng: 3 }, { lat: 3, lng: 3 }, { lat: 3, lng: 2 },
      { lat: 1, lng: 2 }, { lat: 1, lng: 1 }, { lat: 3, lng: 1 }, { lat: 3, lng: 0 },
    ];
    expect(pointInPolygon({ lat: 0.5, lng: 1.5 }, u)).toBe(true);
    expect(pointInPolygon({ lat: 2, lng: 1.5 }, u)).toBe(false);
    expect(pointInPolygon({ lat: 5, lng: 5 }, u)).toBe(false);
  });

  it("picks the smallest of overlapping zones, and nothing outside them all", () => {
    const big = { id: "b", name: "Big", polygon: square(0, 0, 10) };
    const small = { id: "s", name: "Small", polygon: square(2, 2, 1) };
    expect(zoneAt({ lat: 2.5, lng: 2.5 }, [big, small])?.name).toBe("Small");
    expect(zoneAt({ lat: 8, lng: 8 }, [big, small])?.name).toBe("Big");
    expect(zoneAt({ lat: 20, lng: 20 }, [big, small])).toBeNull();
  });
});
