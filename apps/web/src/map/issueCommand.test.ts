import { describe, expect, test } from "vitest";
import { buildGoto, buildFormUp, buildTakeoff, buildLand, buildHalt } from "./issueCommand";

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

describe("fleet commands", () => {
  test("takeoff carries the altitude", () => {
    expect(buildTakeoff([1, 2], ids, 30)).toEqual({
      verb: "takeoff", units: ["uuid-1", "uuid-2"], alt: 30,
    });
  });

  test("takeoff rejects a non-positive altitude — a takeoff to 0 m is not a takeoff", () => {
    expect(() => buildTakeoff([1], ids, 0)).toThrowError(/altitude/);
    expect(() => buildTakeoff([1], ids, -5)).toThrowError(/altitude/);
  });

  test("land and halt name their units and nothing else", () => {
    expect(buildLand([1], ids)).toEqual({ verb: "land", units: ["uuid-1"] });
    expect(buildHalt([1, 2], ids)).toEqual({ verb: "halt", units: ["uuid-1", "uuid-2"] });
  });

  test("every fleet command refuses an empty selection", () => {
    expect(() => buildTakeoff([], ids, 30)).toThrowError(/no_selection/);
    expect(() => buildLand([], ids)).toThrowError(/no_selection/);
    expect(() => buildHalt([], ids)).toThrowError(/no_selection/);
  });

  test("every fleet command refuses an unmapped sysid", () => {
    expect(() => buildTakeoff([9], ids, 30)).toThrowError(/unmapped_sysid: 9/);
    expect(() => buildLand([9], ids)).toThrowError(/unmapped_sysid: 9/);
    expect(() => buildHalt([9], ids)).toThrowError(/unmapped_sysid: 9/);
  });
});
