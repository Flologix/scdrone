import { describe, expect, test } from "vitest";
import { VERBS, isVerb, unitsOf, type Command } from "./command.js";

const sample: Record<string, Command> = {
  goto: { verb: "goto", units: ["a", "b"], at: { lat: 45, lng: -75 } },
  move: { verb: "move", units: ["a", "b"], bearingDeg: 0, distanceM: 80 },
  form_up: { verb: "form_up", units: ["a"], shape: "wedge" },
  takeoff: { verb: "takeoff", units: ["a"], alt: 20 },
  land: { verb: "land", units: ["a"] },
  halt: { verb: "halt", units: ["a"] },
  orbit: { verb: "orbit", units: ["a"], around: { lat: 45, lng: -75 }, radius: 50 },
  follow: { verb: "follow", units: ["a"], target: "b" },
  look_at: { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } },
  survey: { verb: "survey", units: ["a", "b"], zone: "North Field" },
};

describe("VERBS", () => {
  test("has exactly the ten verbs in the spec", () => {
    // `move` joined the original eight in Plan 5, after measuring that a language model
    // cannot compute a destination coordinate: asked for 80 m north it emitted 10 m, and
    // it got the hemisphere sign wrong about half the time. `move` lets it state a
    // bearing and a distance instead, and plan() does the geodesy. `survey`, the first
    // task, joined in the roles-and-tasks spec (2026-12-10): it names a zone, never a lane.
    expect([...VERBS].sort()).toEqual(
      ["follow", "form_up", "goto", "halt", "land", "look_at", "move", "orbit", "survey", "takeoff"],
    );
  });

  test("every verb has a sample command in this test file", () => {
    for (const v of VERBS) expect(sample[v]).toBeDefined();
  });
});

describe("isVerb", () => {
  test("accepts every catalogued verb", () => {
    for (const v of VERBS) expect(isVerb(v)).toBe(true);
  });

  test("rejects anything else", () => {
    expect(isVerb("fly")).toBe(false);
    expect(isVerb("")).toBe(false);
    expect(isVerb("GOTO")).toBe(false);
  });
});

describe("unitsOf", () => {
  test("returns the units of any command", () => {
    for (const v of VERBS) expect(unitsOf(sample[v]!)).toEqual(expect.arrayContaining(["a"]));
  });

  test("does not include a follow target in the unit list", () => {
    // The target is the thing being followed, not a unit receiving the order.
    expect(unitsOf(sample.follow!)).toEqual(["a"]);
  });
});
