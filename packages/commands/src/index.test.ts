import { describe, expect, test } from "vitest";
import * as api from "./index.js";

describe("public surface", () => {
  test("exports the command vocabulary", () => {
    expect(api.VERBS).toBeDefined();
    expect(api.isVerb).toBeTypeOf("function");
    expect(api.unitsOf).toBeTypeOf("function");
  });

  test("exports the executor's pure half", () => {
    expect(api.plan).toBeTypeOf("function");
  });

  test("exports the policy envelope", () => {
    expect(api.check).toBeTypeOf("function");
    expect(api.DEFAULT_ENVELOPE).toBeDefined();
  });

  test("exports the continuous-verb steppers", () => {
    expect(api.isContinuous).toBeTypeOf("function");
    expect(api.orbitStep).toBeTypeOf("function");
    expect(api.targetViolations).toBeTypeOf("function");
  });

  test("exports deconfliction", () => {
    expect(api.deconflict).toBeTypeOf("function");
  });

  test("exports the formation catalogue and geometry", () => {
    expect(api.FORMATION_IDS).toBeDefined();
    expect(api.FORMATION_LABELS).toBeDefined();
    expect(api.normalizeFormationId).toBeTypeOf("function");
    expect(api.getFormationPositions).toBeTypeOf("function");
  });

  test("exports geodesy primitives", () => {
    expect(api.distanceMeters).toBeTypeOf("function");
    expect(api.getBearing).toBeTypeOf("function");
    expect(api.movePoint).toBeTypeOf("function");
  });

  test("exports world helpers", () => {
    expect(api.unitsById).toBeTypeOf("function");
    expect(api.centroidOf).toBeTypeOf("function");
  });

  test("exports the tool surface", () => {
    expect(api.commandTools).toBeTypeOf("function");
    expect(api.parseToolCall).toBeTypeOf("function");
  });

  test("does not leak the hungarian solver — an internal detail", () => {
    expect("hungarian" in api).toBe(false);
  });

  test("exports vector arithmetic", () => {
    expect(api.vec3).toBeTypeOf("function");
    expect(api.norm).toBeTypeOf("function");
    expect(api.ZERO).toEqual({ e: 0, n: 0, u: 0 });
  });

  test("exports the ENU frame", () => {
    expect(api.frameAt).toBeTypeOf("function");
    expect(api.toENU).toBeTypeOf("function");
    expect(api.fromENU).toBeTypeOf("function");
    expect(api.bodyToENU).toBeTypeOf("function");
  });

  test("exports formation offsets and conflict prediction", () => {
    expect(api.formationOffsets).toBeTypeOf("function");
    expect(api.closestApproach).toBeTypeOf("function");
  });
});

describe("end-to-end: tool call to targets", () => {
  test("a model tool call resolves to per-unit targets through the public API", () => {
    const world: api.WorldState = {
      units: [
        {
          id: "a",
          name: "A",
          vehicleClass: "multicopter",
          tier: { tier: "waypoint" },
          position: { lat: 45.4215, lng: -75.6972 },
          altRelM: 10,
          velocity: { e: 0, n: 0, u: 0 },
          batteryPct: 90,
          armed: true,
          lastTelemetryAt: 1_000,
        },
        {
          id: "b",
          name: "B",
          vehicleClass: "multicopter",
          tier: { tier: "waypoint" },
          position: { lat: 45.4216, lng: -75.6972 },
          altRelM: 10,
          velocity: { e: 0, n: 0, u: 0 },
          batteryPct: 90,
          armed: true,
          lastTelemetryAt: 1_000,
        },
      ],
      nowMs: 1_000,
    };

    const command = api.parseToolCall("form_up", {
      units: ["a", "b"],
      shape: "arrowhead",
      lat: 45.4225,
      lng: -75.6972,
    });
    expect(command.verb).toBe("form_up");

    const order: api.Order = {
      id: "o1",
      command,
      issuedBy: { kind: "agent", agentId: "ag1" },
      issuedAt: 1_000,
    };

    const verdict = api.check(
      order,
      { ...api.DEFAULT_ENVELOPE, home: { lat: 45.4215, lng: -75.6972 } },
      world,
    );

    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") {
      expect(verdict.targets).toHaveLength(2);
      for (const t of verdict.targets) expect(t.at).not.toBeNull();
    }
  });
});
