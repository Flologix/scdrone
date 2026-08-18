import { describe, expect, test } from "vitest";
import { VERBS } from "./command.js";
import { FORMATION_IDS } from "./formations.js";
import { commandTools, parseToolCall } from "./tools.js";

describe("commandTools", () => {
  const tools = commandTools();

  test("emits exactly one tool per verb", () => {
    expect(tools).toHaveLength(VERBS.length);
    expect(tools.map((t) => t.function.name).sort()).toEqual([...VERBS].sort());
  });

  test("every tool requires a units array", () => {
    for (const t of tools) {
      expect(t.function.parameters.required).toContain("units");
      expect(t.function.parameters.properties.units!.type).toBe("array");
    }
  });

  test("no tool exposes bearing or spacing — both are derived, not chosen", () => {
    for (const t of tools) {
      const props = Object.keys(t.function.parameters.properties);
      expect(props).not.toContain("bearing_deg");
      expect(props).not.toContain("spacing_m");
    }
  });

  test("form_up constrains shape to the formation catalogue", () => {
    const formUp = tools.find((t) => t.function.name === "form_up")!;
    expect(formUp.function.parameters.properties.shape!.enum).toEqual([...FORMATION_IDS]);
  });

  test("every tool forbids extra properties", () => {
    for (const t of tools) {
      expect(t.function.parameters.additionalProperties).toBe(false);
    }
  });

  test("every tool has a non-empty description", () => {
    for (const t of tools) {
      expect(t.function.description.length).toBeGreaterThan(20);
    }
  });

  test("the whole schema payload stays small enough for a 4B context", () => {
    // FLAI's registry consumed ~84% of a small model's prompt. Eight tools must not.
    expect(JSON.stringify(tools).length).toBeLessThan(4_500);
  });
});

describe("parseToolCall", () => {
  test("builds a goto command", () => {
    const cmd = parseToolCall("goto", { units: ["a"], lat: 45, lng: -75 });
    expect(cmd).toEqual({ verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } });
  });

  test("carries optional altitude through", () => {
    const cmd = parseToolCall("goto", { units: ["a"], lat: 45, lng: -75, alt: 40 });
    expect(cmd).toEqual({ verb: "goto", units: ["a"], at: { lat: 45, lng: -75 }, alt: 40 });
  });

  test("normalises a formation alias", () => {
    const cmd = parseToolCall("form_up", { units: ["a"], shape: "arrowhead" });
    expect(cmd).toEqual({ verb: "form_up", units: ["a"], shape: "wedge" });
  });

  test("rejects an unknown formation", () => {
    expect(() => parseToolCall("form_up", { units: ["a"], shape: "banana" })).toThrowError(
      /unknown_formation: banana/,
    );
  });

  test("rejects an unknown verb", () => {
    expect(() => parseToolCall("explode", { units: ["a"] })).toThrowError(/unknown_verb: explode/);
  });

  test("rejects a missing units array", () => {
    expect(() => parseToolCall("halt", {})).toThrowError(/missing_units/);
  });

  test("rejects an empty units array", () => {
    expect(() => parseToolCall("halt", { units: [] })).toThrowError(/missing_units/);
  });

  test("rejects a non-string unit id", () => {
    expect(() => parseToolCall("halt", { units: [1] })).toThrowError(/missing_units/);
  });

  test("rejects goto without coordinates", () => {
    expect(() => parseToolCall("goto", { units: ["a"] })).toThrowError(/missing_coordinates/);
  });

  test("rejects a non-numeric coordinate", () => {
    expect(() => parseToolCall("goto", { units: ["a"], lat: "north", lng: -75 })).toThrowError(
      /missing_coordinates/,
    );
  });

  test("round-trips every verb the schema advertises", () => {
    const args: Record<string, Record<string, unknown>> = {
      goto: { units: ["a"], lat: 45, lng: -75 },
      form_up: { units: ["a"], shape: "wedge" },
      takeoff: { units: ["a"], alt: 20 },
      land: { units: ["a"] },
      halt: { units: ["a"] },
      orbit: { units: ["a"], lat: 45, lng: -75, radius: 50 },
      follow: { units: ["a"], target: "b" },
      look_at: { units: ["a"], lat: 45, lng: -75 },
    };
    for (const verb of VERBS) {
      expect(parseToolCall(verb, args[verb]!).verb).toBe(verb);
    }
  });
});
