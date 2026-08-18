import { describe, expect, test } from "vitest";
import { deconflict, type Claim } from "./deconflict.js";

const claim = (
  unitId: string,
  owner: Claim["owner"],
  lat: number,
  lng: number,
  altRelM: number | null = 30,
): Claim => ({ unitId, owner, at: { lat, lng }, altRelM });

describe("ownership arbitration", () => {
  test("reports nothing when no unit is claimed twice", () => {
    const claims = [claim("a", { kind: "pilot" }, 45.0, -75.0), claim("b", { kind: "agent", agentId: "g1" }, 45.1, -75.0)];
    expect(deconflict(claims, 5).filter((c) => c.kind === "contested_unit")).toEqual([]);
  });

  test("flags a unit claimed by two agents", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "agent", agentId: "g2" }, 45.1, -75.0),
    ];
    const conflicts = deconflict(claims, 5);
    const contested = conflicts.find((c) => c.kind === "contested_unit");
    expect(contested).toBeDefined();
    expect(contested!.message).toMatch(/a.*g1.*g2/);
  });

  test("does not flag a pilot overriding an agent — the pilot always wins", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "pilot" }, 45.1, -75.0),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "contested_unit")).toEqual([]);
  });
});

describe("spacing conflicts", () => {
  test("flags two units routed within the spacing floor at the same altitude", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "agent", agentId: "g1" }, 45.0, -75.0, 30),
    ];
    const conflicts = deconflict(claims, 5);
    const spacing = conflicts.find((c) => c.kind === "spacing");
    expect(spacing).toBeDefined();
    expect(spacing!.message).toMatch(/a.*b/);
  });

  test("does not flag units separated vertically", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "agent", agentId: "g1" }, 45.0, -75.0, 60),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toEqual([]);
  });

  test("does not flag units separated horizontally", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "pilot" }, 45.001, -75.0, 30),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toEqual([]);
  });

  test("treats an unknown altitude as co-altitude — conservative", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, null),
      claim("b", { kind: "pilot" }, 45.0, -75.0, 30),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toHaveLength(1);
  });

  test("never compares a unit against itself", () => {
    const claims = [claim("a", { kind: "pilot" }, 45.0, -75.0, 30)];
    expect(deconflict(claims, 5)).toEqual([]);
  });
});

describe("determinism", () => {
  test("produces the same conflicts in the same order across calls", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "agent", agentId: "g2" }, 45.0, -75.0),
      claim("b", { kind: "pilot" }, 45.0, -75.0),
    ];
    expect(deconflict(claims, 5)).toEqual(deconflict(claims, 5));
  });
});
