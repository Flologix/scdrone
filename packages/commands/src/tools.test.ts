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

  test("no tool exposes spacing — it is always derived from vehicle class", () => {
    for (const t of tools) {
      expect(Object.keys(t.function.parameters.properties)).not.toContain("spacing_m");
    }
  });

  test("form_up does not expose bearing — there it is derived from centroid to target", () => {
    // Rule 3. Exposing it would let a model state a facing that contradicts the movement
    // it just ordered, and nothing downstream could tell which one it meant.
    const formUp = tools.find((t) => t.function.name === "form_up")!;
    expect(Object.keys(formUp.function.parameters.properties)).not.toContain("bearing_deg");
  });

  test("move exposes bearing, because there it is the intent rather than a derived value", () => {
    // The refinement Rule 3 needed. "Go 80 m north" has no target to derive a bearing
    // from — the bearing IS the order. Withholding it is what forced the model to emit a
    // latitude instead, which it measurably cannot compute.
    const move = tools.find((t) => t.function.name === "move")!;
    const props = Object.keys(move.function.parameters.properties);
    expect(props).toContain("bearing_deg");
    expect(props).toContain("distance_m");
    // And it still must not accept a coordinate: that is the surface being removed.
    expect(props).not.toContain("lat");
    expect(props).not.toContain("lng");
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

  test("the whole schema payload stays a small fraction of the context window", () => {
    // FLAI's registry consumed ~84% of a small model's prompt, which is the failure this
    // guards against. Stated as a budget rather than a magic number so it keeps its
    // meaning as the vocabulary grows: the served model runs an 8192-token window, and at
    // roughly four characters per token the payload must stay under a fifth of it.
    const CONTEXT_TOKENS = 8_192;
    const CHARS_PER_TOKEN = 4;
    const BUDGET_FRACTION = 0.2;
    const limit = CONTEXT_TOKENS * CHARS_PER_TOKEN * BUDGET_FRACTION;
    expect(JSON.stringify(tools).length).toBeLessThan(limit);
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
      move: { units: ["a"], bearing_deg: 0, distance_m: 80 },
      form_up: { units: ["a"], shape: "wedge" },
      takeoff: { units: ["a"], alt: 20 },
      land: { units: ["a"] },
      halt: { units: ["a"] },
      orbit: { units: ["a"], lat: 45, lng: -75, radius: 50 },
      follow: { units: ["a"], target: "b" },
      look_at: { units: ["a"], lat: 45, lng: -75 },
      survey: { units: ["a"], zone: "North Field" },
    };
    for (const verb of VERBS) {
      expect(parseToolCall(verb, args[verb]!).verb).toBe(verb);
    }
  });
});

describe("orbit radius", () => {
  test("refuses a radius of zero or less", () => {
    expect(() => parseToolCall("orbit", { units: ["a"], lat: 1, lng: 1, radius: 0 })).toThrowError(/radius/);
    expect(() => parseToolCall("orbit", { units: ["a"], lat: 1, lng: 1, radius: -5 })).toThrowError(/radius/);
  });
});
