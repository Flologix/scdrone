import { describe, expect, test, vi } from "vitest";
import type { Unit, WorldState } from "@scdrone/commands";
import { MAX_TOOL_CALLS_PER_TURN, runTurn, type TurnDeps } from "./agentLoop.js";
import { scripted, type Turn } from "./llm.js";

const unit = (id: string): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: { lat: -35.363262, lng: 149.165237 }, altRelM: 30,
  velocity: { e: 0, n: 0, u: 0 }, batteryPct: 88, armed: true, lastTelemetryAt: 1_000,
});

const world: WorldState = { nowMs: 1_000, units: [unit("u-1"), unit("u-2")] };

const agent = { id: "a-1", units: ["u-1", "u-2"], objective: "hold station 100 m north" };

/** An executor that records orders and always passes. */
function fakeExec() {
  const orders: unknown[] = [];
  const execute = vi.fn(async (order: never) => {
    orders.push(order);
    return { orderId: `o-${orders.length}`, verdict: { kind: "pass", targets: [] }, dispatched: true, published: [], failed: [] };
  });
  return { orders, execute };
}

const deps = (turns: Turn[], exec = fakeExec()): { deps: TurnDeps; exec: ReturnType<typeof fakeExec> } => ({
  deps: { llm: scripted(turns), execute: exec.execute as never, world: async () => world },
  exec,
});

describe("issuing orders", () => {
  test("runs a tool call through the executor", async () => {
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "goto", args: { units: ["u-1", "u-2"], lat: -35.3623, lng: 149.16524 } }], content: null },
    ]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(1);
    expect(r.ordersIssued).toBe(1);
    expect(r.state).toBe("active");
  });

  test("stamps the order with agent provenance", async () => {
    // This is what drives the ownership halo on the map.
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "halt", args: { units: ["u-1"] } }], content: null },
    ]);
    await runTurn(agent, { kind: "delegated" }, d);
    expect((exec.orders[0] as { issuedBy: unknown }).issuedBy).toEqual({ kind: "agent", agentId: "a-1" });
  });

  test("refuses a tool call naming a unit the agent does not own", async () => {
    // Ownership is the whole safety story. A model that names someone else's aircraft
    // gets told so, and nothing is dispatched.
    const { deps: d, exec } = deps([
      { toolCalls: [{ id: "1", name: "goto", args: { units: ["u-9"], lat: 1, lng: 2 } }], content: null },
    ]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).not.toHaveBeenCalled();
    expect(r.ordersIssued).toBe(0);
    expect(r.notes.join(" ")).toMatch(/not_owned/);
  });

  test("caps tool calls per turn", async () => {
    const many = Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 3 }, (_, i) => ({
      id: String(i), name: "halt", args: { units: ["u-1"] },
    }));
    const { deps: d, exec } = deps([{ toolCalls: many, content: null }]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(MAX_TOOL_CALLS_PER_TURN);
    expect(r.notes.join(" ")).toMatch(/tool_call_cap/);
  });

  test("skips an unparseable tool call but still runs the others", async () => {
    const { deps: d, exec } = deps([{
      toolCalls: [
        { id: "1", name: "goto", args: { units: ["u-1"] } },        // missing lat/lng
        { id: "2", name: "halt", args: { units: ["u-1"] } },
      ],
      content: null,
    }]);
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(exec.execute).toHaveBeenCalledTimes(1);
    expect(r.ordersIssued).toBe(1);
  });
});

describe("concluding", () => {
  test("a turn with no tool calls leaves the agent satisfied", async () => {
    const { deps: d } = deps([{ toolCalls: [], content: "Already holding station. No action needed." }]);
    const r = await runTurn(agent, { kind: "arrived", units: ["u-1"] }, d);
    expect(r.state).toBe("satisfied");
    expect(r.ordersIssued).toBe(0);
  });

  test("issuing an order keeps it active", async () => {
    const { deps: d } = deps([{ toolCalls: [{ id: "1", name: "halt", args: { units: ["u-1"] } }], content: null }]);
    expect((await runTurn(agent, { kind: "delegated" }, d)).state).toBe("active");
  });

  test("a model failure parks the agent in error rather than retrying forever", async () => {
    const d: TurnDeps = {
      llm: { complete: async () => { throw new Error("llm_http_500: boom"); } },
      execute: fakeExec().execute as never,
      world: async () => world,
    };
    const r = await runTurn(agent, { kind: "delegated" }, d);
    expect(r.state).toBe("error");
    expect(r.notes.join(" ")).toMatch(/llm_http_500/);
  });
});

describe("context", () => {
  test("tells the model only about units the agent owns", async () => {
    const w: WorldState = { nowMs: 1_000, units: [unit("u-1"), unit("u-2"), unit("u-3")] };
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "delegated" }, { llm, execute: fakeExec().execute as never, world: async () => w });
    const system = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(system).toContain("u-1");
    expect(system).toContain("u-2");
    expect(system).not.toContain("u-3");
  });

  test("includes the objective and the waking event", async () => {
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "battery_below_reserve", units: ["u-1"] },
      { llm, execute: fakeExec().execute as never, world: async () => world });
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(text).toContain("hold station 100 m north");
    expect(text).toContain("battery_below_reserve");
  });

  test("states the local metres-per-degree, because the model cannot derive it", async () => {
    // Measured in Task 1: a 7B asked to move 100 m north of latitude -35.36 produced a
    // latitude 100 m SOUTH. Giving it the conversion and the sign removes the arithmetic
    // it is worst at.
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "delegated" },
      { llm, execute: fakeExec().execute as never, world: async () => world });
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    // Assert the property, not the formatting: whatever digits it prints, the stated
    // degrees-per-metre must actually be degrees per metre.
    const m = text.match(/1 metre north\s+=\s+([0-9.]+) degrees/);
    expect(m).not.toBeNull();
    // Within 0.1% of true. The prompt prints 8 decimal places, which over 100 m is a
    // few centimetres of error — far below anything that matters to an aircraft.
    const stated = Number(m![1]);
    expect(Math.abs(stated - 1 / 111_320) / (1 / 111_320)).toBeLessThan(0.001);
    expect(text.toLowerCase()).toContain("southern hemisphere");
  });

  test("tells the model what it has already done", async () => {
    // Without this the agent has no memory across turns. Given "move 80 m north of where
    // you are now", it moved, the arrival woke it, it read the same objective against its
    // new position and ordered another 80 m — five times, 493 m downrange, before a human
    // intervened. History is what lets it recognise it already acted.
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(
      agent,
      { kind: "arrived", units: ["u-1"] },
      {
        llm, execute: fakeExec().execute as never, world: async () => world,
        history: [
          { atMs: world.nowMs - 30_000, wokenBy: "delegated", orderKeys: ['move:{"bearingDeg":0,"distanceM":80}'], state: "active", notes: "move → pass (dispatched)" },
        ],
        nowMs: world.nowMs,
      },
    );
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(text).toContain("already");
    expect(text).toContain("distanceM");
    expect(text).toMatch(/30 s ago|30s ago/);
  });

  test("says so explicitly when there is no history yet", async () => {
    // Silence would read as "nothing has happened", which is true but easy to miss. A
    // first turn should know it is the first turn.
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "delegated" },
      { llm, execute: fakeExec().execute as never, world: async () => world, history: [], nowMs: world.nowMs });
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(text.toLowerCase()).toMatch(/no orders yet|not issued any/);
  });

  test("forbids arithmetic expressions in arguments", async () => {
    // Also measured in Task 1: the model emitted `"lat": -35.36326 + 0.001`, which is not
    // valid JSON, so the tool call was silently dropped by the parser.
    const llm = scripted([{ toolCalls: [], content: "ok" }]);
    await runTurn(agent, { kind: "delegated" },
      { llm, execute: fakeExec().execute as never, world: async () => world });
    const text = llm.calls[0]!.map((m) => ("content" in m ? m.content : "")).join("\n");
    expect(text.toLowerCase()).toContain("literal");
  });
});
