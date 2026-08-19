import { describe, expect, test } from "vitest";
import { eventKey, shouldWake, type AgentEvent, type AgentSnapshot } from "./wake.js";

const agent = (over: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
  id: "a-1",
  units: ["u-1", "u-2"],
  state: "active",
  handled: new Set<string>(),
  ...over,
});

describe("ownership filtering", () => {
  test("wakes for an event about an owned unit", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: ["u-1"] })).toBe(true);
  });

  test("ignores an event about a unit it does not own", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: ["u-9"] })).toBe(false);
  });

  test("wakes when only some of the event's units are owned", () => {
    expect(shouldWake(agent(), { kind: "unit_lost", units: ["u-9", "u-2"] })).toBe(true);
  });

  test("ignores an event naming no units", () => {
    expect(shouldWake(agent(), { kind: "arrived", units: [] })).toBe(false);
  });
});

describe("repeat suppression", () => {
  test("suppresses an event already handled at this state", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });

  test("a different event kind on the same unit still wakes", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "battery_below_reserve", units: ["u-1"] })).toBe(true);
  });

  test("the same kind on a different unit still wakes", () => {
    const handled = new Set([eventKey({ kind: "arrived", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "arrived", units: ["u-2"] })).toBe(true);
  });

  test("an event with no units has no dangling separator", () => {
    // It is read by humans in the audit table and by the model in its own prompt.
    expect(eventKey({ kind: "delegated" })).toBe("delegated");
  });

  test("event keys ignore unit order", () => {
    expect(eventKey({ kind: "arrived", units: ["u-2", "u-1"] }))
      .toBe(eventKey({ kind: "arrived", units: ["u-1", "u-2"] }));
  });
});

describe("agent state", () => {
  test("delegation always wakes, even with nothing handled", () => {
    expect(shouldWake(agent(), { kind: "delegated" })).toBe(true);
  });

  test("an ended agent never wakes", () => {
    expect(shouldWake(agent({ state: "ended" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
    expect(shouldWake(agent({ state: "ended" }), { kind: "delegated" })).toBe(false);
  });

  test("an errored agent never wakes — it needs an operator, not another turn", () => {
    expect(shouldWake(agent({ state: "error" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });

  test("a satisfied agent wakes when the world contradicts its conclusion", () => {
    // It decided the objective was met. Losing a unit or dropping below reserve means
    // that conclusion may no longer hold, so it gets to reconsider.
    const s = agent({ state: "satisfied" });
    expect(shouldWake(s, { kind: "unit_lost", units: ["u-1"] })).toBe(true);
    expect(shouldWake(s, { kind: "battery_below_reserve", units: ["u-1"] })).toBe(true);
    expect(shouldWake(s, { kind: "revoked", units: ["u-1"] })).toBe(true);
  });

  test("a satisfied agent does not re-wake on arrival", () => {
    // Arriving is the expected consequence of what it already did.
    expect(shouldWake(agent({ state: "satisfied" }), { kind: "arrived", units: ["u-1"] })).toBe(false);
  });
});

describe("revocation", () => {
  test("wakes on revocation of an owned unit", () => {
    expect(shouldWake(agent(), { kind: "revoked", units: ["u-1"] })).toBe(true);
  });

  test("wakes even though the units are already gone from its fleet", () => {
    // The real preemption sequence: ownership is released first, so by the time the
    // agent is woken it no longer lists the revoked unit. An ownership test here would
    // suppress exactly the event that matters.
    const shortHanded = agent({ units: ["u-1"] });
    expect(shouldWake(shortHanded, { kind: "revoked", units: ["u-2"] })).toBe(true);
  });

  test("revocation is never suppressed as a repeat", () => {
    // Losing a second unit matters even if losing the first already woke it.
    const handled = new Set([eventKey({ kind: "revoked", units: ["u-1"] })]);
    expect(shouldWake(agent({ handled }), { kind: "revoked", units: ["u-1"] })).toBe(true);
  });
});
