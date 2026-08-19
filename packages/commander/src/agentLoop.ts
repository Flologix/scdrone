// One agent turn: context in, orders out.
//
// The loop deliberately does not verify geometry, altitude, spacing or battery — that is
// `check()`'s job inside `executeOrder`, and duplicating it here would create a second
// opinion about what is safe. What this file does own is the one thing the envelope
// cannot know: whether the agent is allowed to name these units at all.

import {
  commandTools, parseToolCall,
  type AgentEvent, type AgentState, type Command, type Order, type UnitId, type WorldState,
} from "@scdrone/commands";
import type { ExecuteResult } from "@scdrone/runtime";
import type { LlmClient, Message } from "./llm.js";

/** A model that wants twenty orders for one battery warning is confused, not thorough. */
export const MAX_TOOL_CALLS_PER_TURN = 4;

/** Metres per degree of latitude. Near enough anywhere for a navigation hint. */
const M_PER_DEG_LAT = 111_320;

export type AgentRecord = {
  id: string;
  units: readonly UnitId[];
  objective: string;
};

/**
 * One past turn, as the agent will be reminded of it.
 *
 * This is the memory the loop had none of. Without it every turn starts blank, so an
 * agent given a position-relative objective re-derives the same order forever — measured
 * live: five identical "80 m north" orders and 493 m of travel before a human stopped it.
 * It is also the record worth mining afterwards, because it captures the turns that
 * decided to do *nothing*, which leave no trace in the order log.
 */
export type TurnRecord = {
  atMs: number;
  /** Event key that woke the turn: "arrived:u-1". */
  wokenBy: string;
  orderKeys: string[];
  state: AgentState;
  notes: string;
};

/** How many past turns the agent is reminded of. Enough to see a loop forming, few
 *  enough that the prompt stays mostly about the present. */
export const HISTORY_TURNS = 5;

export type TurnDeps = {
  llm: LlmClient;
  /** Bound `executeOrder`, so the loop cannot reach MQTT any other way. */
  execute: (order: Order) => Promise<ExecuteResult>;
  world: () => Promise<WorldState>;
  /** Most recent turns, oldest first. Omitted only by callers that have none. */
  history?: readonly TurnRecord[];
  /** Clock, injected so history ages are testable. */
  nowMs?: number;
};

export type TurnResult = {
  state: AgentState;
  ordersIssued: number;
  /** Human-readable trail for the order log and the operator. */
  notes: string[];
  /**
   * Stable identity of each order issued, so the registry can spot an agent repeating
   * itself. A relative objective — "move 80 m north of where you are now" — is satisfied
   * by no position, so an agent acting on it will re-issue the same order every time it
   * arrives, forever. Every one of those orders is individually legal, so the envelope
   * never objects.
   */
  orderKeys: string[];
};

function describeUnits(world: WorldState, owned: readonly UnitId[]): string {
  const set = new Set(owned);
  const lines = world.units
    .filter((u) => set.has(u.id))
    .map((u) => {
      const pos = u.position ? `${u.position.lat.toFixed(6)}, ${u.position.lng.toFixed(6)}` : "position unknown";
      return `  ${u.id}  ${pos}  alt ${u.altRelM.toFixed(0)} m  battery ${u.batteryPct}%  ${u.armed ? "armed" : "disarmed"}`;
    });
  return lines.length > 0 ? lines.join("\n") : "  (no telemetry for any owned unit)";
}

/**
 * Spell out the local coordinate arithmetic.
 *
 * Measured against Qwen2.5-7B-AWQ during Plan 5 Task 1: asked to move 100 m north of
 * latitude −35.36, it produced a latitude 100 m *south*. Small models get the sign wrong
 * in the southern hemisphere, and they cannot reliably derive metres-per-degree at all.
 * Both are cheap to state and expensive to leave implicit — an order that flies the wrong
 * way is still a perfectly legal order, so the envelope will not catch it.
 */
function navigationHint(world: WorldState, owned: readonly UnitId[]): string {
  const set = new Set(owned);
  const fixes = world.units.filter((u) => set.has(u.id) && u.position != null);
  if (fixes.length === 0) return "";

  const lat = fixes.reduce((a, u) => a + u.position!.lat, 0) / fixes.length;
  const degPerMLat = 1 / M_PER_DEG_LAT;
  const degPerMLng = 1 / (M_PER_DEG_LAT * Math.max(Math.cos((lat * Math.PI) / 180), 1e-6));
  const hemisphere =
    lat < 0
      ? "You are in the SOUTHERN hemisphere: latitude is negative, and moving NORTH makes it INCREASE toward zero (e.g. -35.3633 + 0.0009 is 100 m north)."
      : "You are in the NORTHERN hemisphere: moving NORTH makes latitude INCREASE.";

  return [
    "Coordinate arithmetic at your current position:",
    `  1 metre north  = ${degPerMLat.toFixed(8)} degrees of latitude`,
    `  1 metre east   = ${degPerMLng.toFixed(8)} degrees of longitude`,
    `  ${hemisphere}`,
    "  Moving EAST makes longitude increase; WEST makes it decrease.",
  ].join("\n");
}

/** What the agent has already done, so it can tell progress from repetition. */
function describeHistory(history: readonly TurnRecord[], nowMs: number): string {
  if (history.length === 0) {
    return "You have not issued any orders yet — no orders yet this delegation.";
  }
  const lines = history.slice(-HISTORY_TURNS).map((t) => {
    const ago = Math.max(0, Math.round((nowMs - t.atMs) / 1000));
    const what = t.orderKeys.length > 0 ? t.orderKeys.join(", ") : "no order issued";
    return `  ${ago} s ago · woken by ${t.wokenBy} · ${what}`;
  });
  return [
    "What you have ALREADY done this delegation:",
    ...lines,
    "If an order below already achieved the objective, do not repeat it — say the objective is met.",
  ].join("\n");
}

function buildMessages(
  agent: AgentRecord,
  event: AgentEvent,
  world: WorldState,
  history: readonly TurnRecord[],
  nowMs: number,
): Message[] {
  const system = [
    "You are a commander agent for a fleet of drones.",
    "",
    `You own exactly these units: ${JSON.stringify(agent.units)}.`,
    "You may not command any other unit. Naming one is refused.",
    "",
    "Current state of your units:",
    describeUnits(world, agent.units),
    "",
    navigationHint(world, agent.units),
    "",
    describeHistory(history, nowMs),
    "",
    `Your objective: ${agent.objective}`,
    "",
    "Issue orders only through the provided tools. Every call must name units explicitly.",
    "Every numeric argument must be a LITERAL decimal number you have already worked out.",
    "Never write an arithmetic expression such as `-35.36 + 0.0009` — compute it and emit",
    "the result, because an expression is not valid JSON and the call will be discarded.",
    "If the objective is already met, call no tool and say briefly why.",
    "Safety limits — altitude, geofence, spacing, battery — are enforced for you; do not",
    "try to work around a refusal, correct the order instead.",
  ].join("\n");

  const woken =
    event.kind === "delegated"
      ? "You have just been delegated these units. Decide your first action."
      : `Woken by: ${event.kind} affecting ${JSON.stringify(event.units)}. Decide what to do.`;

  return [
    { role: "system", content: system },
    { role: "user", content: woken },
  ];
}

/** Identity of a command for repeat detection: the verb and its arguments, units aside. */
function orderKey(command: Command): string {
  const { verb, units: _units, ...rest } = command as Record<string, unknown> & { verb: string; units: unknown };
  return `${verb}:${JSON.stringify(rest, Object.keys(rest).sort())}`;
}

export async function runTurn(
  agent: AgentRecord,
  event: AgentEvent,
  deps: TurnDeps,
): Promise<TurnResult> {
  const notes: string[] = [];
  const orderKeys: string[] = [];
  const world = await deps.world();

  let turn;
  try {
    turn = await deps.llm.complete(
      buildMessages(agent, event, world, deps.history ?? [], deps.nowMs ?? Date.now()),
      commandTools(),
    );
  } catch (err) {
    // Parking beats retrying: a model that is down stays down, and a loop that keeps
    // trying burns a GPU while an operator sees nothing wrong.
    notes.push(`llm_failed: ${err instanceof Error ? err.message : String(err)}`);
    return { state: "error", ordersIssued: 0, notes, orderKeys };
  }

  const calls = turn.toolCalls.slice(0, MAX_TOOL_CALLS_PER_TURN);
  if (turn.toolCalls.length > calls.length) {
    notes.push(`tool_call_cap: ${turn.toolCalls.length} calls requested, ran ${calls.length}`);
  }

  const owned = new Set(agent.units);
  let ordersIssued = 0;

  for (const call of calls) {
    let command: Command;
    try {
      command = parseToolCall(call.name, call.args);
    } catch (err) {
      notes.push(`bad_tool_call ${call.name}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }

    // The one check that belongs here rather than in the envelope: the envelope knows
    // what is safe, not who is allowed to ask.
    const trespass = command.units.filter((u) => !owned.has(u));
    if (trespass.length > 0) {
      notes.push(`not_owned: ${JSON.stringify(trespass)} — refused, agent owns ${JSON.stringify(agent.units)}`);
      continue;
    }

    const order: Order = {
      id: crypto.randomUUID(),
      command,
      issuedBy: { kind: "agent", agentId: agent.id },
      issuedAt: Date.now(),
    };
    const result = await deps.execute(order);
    ordersIssued++;
    orderKeys.push(orderKey(command));
    notes.push(`${command.verb} → ${result.verdict.kind}${result.dispatched ? " (dispatched)" : ""}`);
  }

  // No orders and no refusals means the model looked and chose to act on nothing, which
  // is the definition of satisfied. Refusals leave it active so it can correct itself
  // on the next event.
  const state: AgentState = ordersIssued === 0 && notes.length === 0 ? "satisfied" : "active";
  if (turn.content) notes.push(`said: ${turn.content.slice(0, 200)}`);
  return { state, ordersIssued, notes, orderKeys };
}
