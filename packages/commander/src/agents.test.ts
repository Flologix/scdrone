import { describe, expect, test, vi } from "vitest";
import type { WorldState } from "@scdrone/commands";
import { AgentRegistry, type RegistryDeps } from "./agents.js";

const world: WorldState = { nowMs: 1_000, units: [] };

/** An in-memory stand-in for the store, so the registry is testable without Postgres. */
function fakeStore() {
  const rows = new Map<string, { id: string; unitIds: string[]; objective: string; state: string; detail: string | null }>();
  const base = {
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
    turns: [] as Array<{ agentId: string; wokenBy: string; orderKeys: string[]; state: string }>,
    insertTurn: vi.fn(async function (this: never, _pool: never, row: never) {
      (fake.turns as unknown[]).push(row);
    }),
    loadRecentTurns: vi.fn(async () => []),
  };
  const fake = base;
  return fake;
}

const deps = (over: Partial<RegistryDeps> = {}): RegistryDeps => ({
  pool: {} as never,
  store: fakeStore() as never,
  world: async () => world,
  runTurn: vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [], orderKeys: ["k"] })),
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
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [], orderKeys: ["k"] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "hold");
    await r.drain();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(runTurn.mock.calls[0]![1]).toEqual({ kind: "delegated" });
  });
});

describe("event routing", () => {
  test("routes an event only to the owning agent", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: ["x"], orderKeys: [] }));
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
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] }));
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "one");
    await r.drain();
    runTurn.mockClear();
    await r.handleEvents([{ kind: "arrived", units: ["u-9"] }]);
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });

  test("does not wake twice for the same event", async () => {
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] }));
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
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 1, notes: [], orderKeys: ["k"] }));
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
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] }));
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
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] }));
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

  test("does not resurrect an active row that owns nothing", async () => {
    // Seen for real: a crash left an agent row `active` with an empty unit list. It
    // rehydrated, held nothing, could never act, and sat in the UI looking alive.
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: [], objective: "orphaned" });
    const r = new AgentRegistry(deps({ store: store as never }));
    await r.rehydrate();
    expect(r.list().filter((a) => a.state !== "ended")).toHaveLength(0);
    expect(store.updateAgent).toHaveBeenCalledWith({}, "a-1", expect.objectContaining({ state: "ended" }));
  });

  test("restores the agent's turn history, so memory survives a restart", async () => {
    // Otherwise a restart hands a flying agent total amnesia, and it re-derives the very
    // order it already issued — the runaway, but now triggered by a deploy.
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1"], objective: "hold" });
    store.loadRecentTurns.mockResolvedValue([
      { agentId: "a-1", wokenBy: "delegated", orderKeys: ['move:{"bearingDeg":0,"distanceM":80}'],
        state: "active", notes: "move → pass", atMs: 1_000 },
    ] as never);

    const seen: Array<readonly unknown[]> = [];
    const runTurn = vi.fn(async (_a: never, _e: never, history: readonly unknown[]) => {
      seen.push([...history]);
      return { state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] };
    });

    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.rehydrate();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();

    expect(seen[0]).toHaveLength(1);
    expect((seen[0]![0] as { orderKeys: string[] }).orderKeys[0]).toContain("distanceM");
  });

  test("rehydration does not immediately burn a turn", async () => {
    // Resuming from live telemetry means waiting for the next real event, not
    // re-deciding on startup with a world that has not changed.
    const store = fakeStore();
    await store.insertAgent({} as never, { id: "a-1", unitIds: ["u-1"], objective: "x" });
    const runTurn = vi.fn(async () => ({ state: "active" as const, ordersIssued: 0, notes: [], orderKeys: [] }));
    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.rehydrate();
    await r.drain();
    expect(runTurn).not.toHaveBeenCalled();
  });
});

describe("loop breaking", () => {
  // The defect this guards: given "move 80 m north of where you are now", the agent
  // moved 80 m, the arrival woke it, it read the same objective against its new
  // position, and ordered another 80 m north. Five times in sixty seconds. The aircraft
  // was 493 m downrange before a human stopped it, and nothing in the envelope objects —
  // every one of those orders is individually legal.
  const repeatTurn = (verb: string) =>
    vi.fn(async () => ({
      state: "active" as const,
      ordersIssued: 1,
      notes: [`${verb} → pass (dispatched)`],
      orderKeys: [`${verb}:{"bearingDeg":0,"distanceM":80}`],
    }));

  test("an agent repeating an identical order is stopped", async () => {
    const runTurn = repeatTurn("move");
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "move 80 m north of where you are now");
    await r.drain();

    // Arrival wakes it; it repeats the same order; the second identical order is the
    // signal that the objective cannot be reached this way.
    for (let i = 0; i < 5; i++) {
      await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
      await r.drain();
    }

    if (!a.ok) return;
    const agent = r.list().find((x) => x.id === a.agentId)!;
    expect(agent.state).toBe("error");
    expect(agent.notes.join(" ")).toMatch(/same order/i);
    // Three turns at most: the delegation, the first arrival, and the second arrival
    // whose identical order reveals the loop. It must not reach the fourth.
    expect(runTurn.mock.calls.length).toBeLessThanOrEqual(3);
  });

  test("stops an agent repeating one order across DIFFERENT events", async () => {
    // Measured with four aircraft. Each unit arrives separately, so the wake events are
    // `arrived:u-1`, `arrived:u-2`, `arrived:u-3` … — all different keys. The same-event
    // rule never matches, and the fleet ran ~400 m downrange on five identical orders.
    // A run of identical orders is a loop whatever woke it.
    const runTurn = repeatTurn("move");
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1", "u-2", "u-3", "u-4"], "move the group 120 m north");
    await r.drain();

    for (const unit of ["u-1", "u-2", "u-3", "u-4"]) {
      await r.handleEvents([{ kind: "arrived", units: [unit] }]);
      await r.drain();
    }

    if (!a.ok) return;
    const agent = r.list().find((x) => x.id === a.agentId)!;
    expect(agent.state).toBe("error");
    expect(agent.notes.join(" ")).toMatch(/same order/i);
  });

  test("a different order after the first does not trip the breaker", async () => {
    let n = 0;
    const runTurn = vi.fn(async () => {
      n += 1;
      return {
        state: "active" as const, ordersIssued: 1, notes: [`move → pass`],
        orderKeys: [`move:{"bearingDeg":0,"distanceM":${n * 10}}`],
      };
    });
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "patrol");
    await r.drain();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();
    if (!a.ok) return;
    expect(r.list().find((x) => x.id === a.agentId)!.state).toBe("active");
  });

  test("a turn that issues nothing does not trip the breaker", async () => {
    const runTurn = vi.fn(async () => ({
      state: "satisfied" as const, ordersIssued: 0, notes: [], orderKeys: [],
    }));
    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "hold");
    await r.drain();
    if (!a.ok) return;
    expect(r.list().find((x) => x.id === a.agentId)!.state).toBe("satisfied");
  });
});

describe("turn history", () => {
  test("accumulates across turns and is given back to the agent", async () => {
    // The memory the loop had none of. Without it an agent re-derives the same order
    // from the same objective forever.
    const seen: Array<readonly unknown[]> = [];
    const runTurn = vi.fn(async (_a: never, _e: never, history: readonly unknown[]) => {
      seen.push([...history]);
      return { state: "active" as const, ordersIssued: 1, notes: ["move → pass"], orderKeys: [`move:${seen.length}`] };
    });
    const r = new AgentRegistry(deps({ runTurn }));
    await r.delegate(["u-1"], "patrol");
    await r.drain();
    await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
    await r.drain();

    expect(seen[0]).toHaveLength(0);           // first turn knows nothing
    expect(seen[1]).toHaveLength(1);           // second turn sees the first
    expect((seen[1]![0] as { orderKeys: string[] }).orderKeys).toEqual(["move:1"]);
  });

  test("persists every turn, including one that issued no order", async () => {
    // The turns that decide to do nothing leave no trace in the order log, and they are
    // exactly the ones worth reading later.
    const store = fakeStore();
    const runTurn = vi.fn(async () => ({
      state: "satisfied" as const, ordersIssued: 0, notes: ["said: already there"], orderKeys: [],
    }));
    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.delegate(["u-1"], "hold");
    await r.drain();
    expect(store.insertTurn).toHaveBeenCalledTimes(1);
    expect(store.turns[0]).toMatchObject({ wokenBy: "delegated", orderKeys: [], state: "satisfied" });
  });

  test("records the turn that trips the repeat breaker", async () => {
    const store = fakeStore();
    const runTurn = vi.fn(async () => ({
      state: "active" as const, ordersIssued: 1, notes: ["move → pass"], orderKeys: ["move:same"],
    }));
    const r = new AgentRegistry(deps({ store: store as never, runTurn }));
    await r.delegate(["u-1"], "loop");
    await r.drain();
    for (let i = 0; i < 3; i++) {
      await r.handleEvents([{ kind: "arrived", units: ["u-1"] }]);
      await r.drain();
    }
    expect(store.turns.some((t) => t.state === "error")).toBe(true);
  });

  test("a failed history write does not take the agent down", async () => {
    const store = fakeStore();
    store.insertTurn.mockRejectedValue(new Error("disk on fire") as never);
    const r = new AgentRegistry(deps({ store: store as never }));
    const a = await r.delegate(["u-1"], "hold");
    await r.drain();
    if (!a.ok) return;
    expect(r.list().find((x) => x.id === a.agentId)!.state).toBe("active");
  });
});

describe("release", () => {
  test("a turn finishing after release does not resurrect the agent", async () => {
    // release() ran while a turn was already in flight; the turn completed and wrote the
    // agent back to active, so it kept its state and looked alive in the UI.
    let unblock: () => void = () => {};
    const gate = new Promise<void>((res) => { unblock = res; });
    const runTurn = vi.fn(async () => {
      await gate;
      return { state: "active" as const, ordersIssued: 1, notes: ["move → pass"], orderKeys: ["move:x"] };
    });

    const r = new AgentRegistry(deps({ runTurn }));
    const a = await r.delegate(["u-1"], "hold");
    if (!a.ok) return;

    await r.release(a.agentId);      // turn is still blocked inside runTurn
    unblock();
    await r.drain();

    const agent = r.list().find((x) => x.id === a.agentId)!;
    expect(agent.state).toBe("ended");
    expect(r.ownerOfUnit("u-1")).toBeNull();
  });
});
