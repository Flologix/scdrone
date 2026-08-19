import { describe, expect, test } from "vitest";
import { buildGoto, buildFormUp } from "./issueCommand";

const ids = { 1: "uuid-1", 2: "uuid-2" } as Record<number, string>;

describe("buildGoto", () => {
  test("maps sysids to unit ids", () => {
    const c = buildGoto([1, 2], ids, { lat: 45, lng: -75 });
    expect(c).toEqual({ verb: "goto", units: ["uuid-1", "uuid-2"], at: { lat: 45, lng: -75 } });
  });

  test("throws when a sysid has no unit id — better than commanding the wrong drone", () => {
    expect(() => buildGoto([1, 9], ids, { lat: 45, lng: -75 })).toThrowError(/unmapped_sysid: 9/);
  });

  test("throws on an empty selection", () => {
    expect(() => buildGoto([], ids, { lat: 45, lng: -75 })).toThrowError(/no_selection/);
  });
});

describe("buildFormUp", () => {
  test("carries the shape and destination", () => {
    const c = buildFormUp([1], ids, "wedge", { lat: 45, lng: -75 });
    expect(c).toEqual({ verb: "form_up", units: ["uuid-1"], shape: "wedge", at: { lat: 45, lng: -75 } });
  });

  test("omits the destination when forming up in place", () => {
    expect(buildFormUp([1], ids, "wedge", null)).toEqual({
      verb: "form_up", units: ["uuid-1"], shape: "wedge",
    });
  });

  test("rejects an unknown shape", () => {
    expect(() => buildFormUp([1], ids, "banana", null)).toThrowError(/unknown_formation: banana/);
  });

  test("normalises a shape alias", () => {
    expect(buildFormUp([1], ids, "arrowhead", null).shape).toBe("wedge");
  });
});
