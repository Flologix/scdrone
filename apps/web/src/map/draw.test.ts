import { describe, expect, test } from "vitest";
import { AGENT_COLORS, agentColor, UNIT_COLORS, unitColor } from "./draw";

describe("unitColor", () => {
  test("a healthy armed unit uses the nominal colour", () => {
    expect(unitColor({ stale: false, armed: true, batteryPct: 90 })).toBe(UNIT_COLORS.nominal);
  });

  test("a disarmed unit reads as idle", () => {
    expect(unitColor({ stale: false, armed: false, batteryPct: 90 })).toBe(UNIT_COLORS.idle);
  });

  test("low battery overrides armed state", () => {
    expect(unitColor({ stale: false, armed: true, batteryPct: 15 })).toBe(UNIT_COLORS.critical);
  });

  test("stale overrides everything — an unseen unit is not 'nominal'", () => {
    expect(unitColor({ stale: true, armed: true, batteryPct: 90 })).toBe(UNIT_COLORS.lost);
    expect(unitColor({ stale: true, armed: true, batteryPct: 10 })).toBe(UNIT_COLORS.lost);
  });

  test("unknown battery is treated as critical, not nominal", () => {
    // Consistent with the rest of the system: missing data errs toward attention.
    expect(unitColor({ stale: false, armed: true, batteryPct: null })).toBe(UNIT_COLORS.critical);
  });

  test("every state maps to a defined colour", () => {
    for (const stale of [true, false])
      for (const armed of [true, false])
        for (const batteryPct of [null, 0, 15, 50, 100])
          expect(unitColor({ stale, armed, batteryPct })).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });
});

describe("agentColor", () => {
  test("is stable for the same agent id", () => {
    expect(agentColor("agent-abc")).toBe(agentColor("agent-abc"));
  });

  test("different agents usually get different colours", () => {
    const seen = new Set(["a", "b", "c", "d", "e"].map((id) => agentColor(`agent-${id}`)));
    expect(seen.size).toBeGreaterThan(1);
  });

  test("always returns a defined palette colour", () => {
    for (let i = 0; i < 50; i++) {
      expect(AGENT_COLORS).toContain(agentColor(`agent-${i}`));
    }
  });

  test("does not collide with the unit-state ramp", () => {
    // Ownership and health are different questions and must stay separable at a glance.
    const stateColors = [UNIT_COLORS.nominal, UNIT_COLORS.idle, UNIT_COLORS.critical, UNIT_COLORS.lost];
    for (const c of AGENT_COLORS) expect(stateColors).not.toContain(c);
  });
});
