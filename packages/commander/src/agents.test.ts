import { describe, expect, test, vi } from "vitest";
import type { WorldState } from "@scdrone/commands";
import { AgentRegistry, type RegistryDeps } from "./agents.js";

const world: WorldState = { nowMs: 1_000, units: [] };

/** An in-memory stand-in for the store, so the registry is testable without Postgres. */
function fakeStore() {
  const rows = new Map<string, { id: string; unitIds: string[]; objective: string; state: string; detail: string | null }>();
  return {
    rows,
    insertAgent: vi.fn(async (_pool: never, a: { id: string; unitIds: string[]; objective: string }) => {
      const row = { id: a.id, unitIds: a.unitIds, objective: a.objective, state: "active" as const, detail: null };
      rows.set(row.id, row);
      return row;
    }),
    updateAgent: vi.fn(async (_pool: never, id: string, patch: Record<string, unknown>) => {
      const row = rows.get(id);
      if (row) Object.assign(row, patch);
    }),
    loadActiveAgents: vi.fn(async () => [...rows.values()].filter((r) => r.state === "active")),
  };
}

const deps = (over: Partial<RegistryDeps> = {}): RegistryDeps => ({
  pool: {} as never,
  store: fakeStore() as never,
  world: async () => world,
  runTurn: vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] })),
  ...over,
});

describe("delegate", () => {
  test("creates an agent that owns its units", async () => {
    const r = new AgentRegistry(deps());
    const res = await r.delegate(["u-1", "u-2"], "hold station");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(r.ownerOfUnit("u-1")).toBe(res.agentId);
  });

  test("refuses units already owned by another agent", async () => {
    const r = new AgentRegistry(deps());
    await r.delegate(["u-1"], "first");
    const second = await r.delegate(["u-1", "u-2"], "second");
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.conflicts[0]!.unitId).toBe("u-1");
  });

  test("a refused delegation leaves no agent behind", async () => {
    const r = new AgentRegistry(deps());
    await r.delegate(["u-1"], "first");
    await r.delegate(["u-1"], "second");
    expect(r.list()).toHaveLength(1);
  });

  test("concurrent delegations of the same unit — exactly one wins", async () => {
    // The claim must commit before the INSERT await, or both calls pass the check and
    // the loser leaves an orphaned active row owning units it does not hold.
    const r = new AgentRegistry(deps());
    const [a, b] = await Promise.all([r.delegate(["u-1"], "first"), r.delegate(["u-1"], "second")]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(r.list()).toHaveLength(1);
  });

  test("delegating wakes the agent immediately", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "hold");
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[0]![1]).toEqual({ kind: "delegated" });
  });
});

describe("event routing", () => {
  test("routes an event only to the owning agent", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: ["x"] }));
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "one");
    await r.delegate(["u-2"], "two");
    await r.drain();
    runTurn.mockClear();

    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
    if (!a.ok) return;
    expect((runTurn.mock.calls[0]![0] as { id: string }).id).toBe(a.agentId);
  });

  test("suppresses an event for units nobody owns", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-9"] }]);
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });

  test("does not wake twice for the same event", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
  });

  test("issuing an order clears handled events, so arrival can fire again", async () => {
    // A new order makes every prior conclusion provisional: arriving at the new target
    // is genuinely new information.
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(2);
  });
});

describe("preemption", () => {
  test("releases the named units and wakes the agent", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1", "u-2", "u-3"], "three");
    await r.drain();
    runTurn.mockClear();

    await r.preempt(["u-2"]);
    await r.drain();

    expect(r.ownerOfUnit("u-2")).toBeNull();
    if (!a.ok) return;
    expect(r.ownerOfUnit("u-1")).toBe(a.agentId);
    expect(runTurn.mock.calls[0]![1]).toEqual({ kind: "revoked", units: ["u-2"] });
  });

  test("an agent that loses its last unit ends", async () => {
    const r = new AgentRegistry(deps());
    const a = await r.delegate(["u-1"], "one");
    await r.drain();
    await r.preempt(["u-1"]);
    await r.drain();
    if (!a.ok) return;
    expect(r.list().find((x) => x.id === a.agentId)!.state).toBe("ended");
  });

  test("preempting units nobody owns is a no-op", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.preempt(["u-9"]);
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe("rehydrate", () => {
  test("re-claims units for agents that were active", async () => {
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1", "u-2"], objective: "survived a restart" });
    const r = new AgentRegistry(deps({ store: store as never }));
    await r.rehydrate();
    expect(r.ownerOfUnit("u-1")).toBe("a-1");
    expect(r.list()).toHaveLength(1);
  });

  test("rehydration does not immediately burn a turn", async () => {
    // Resuming from live telemetry means waiting for the next real event, not
    // re-deciding on startup with a world that has not changed.
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1"], objective: "x" });
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [] }));
    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.rehydrate();
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });
});
