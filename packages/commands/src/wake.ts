// The cheap path. Every event passes through here before any token is spent.
//
// The guard drops only what is definitionally immaterial: events about units the agent
// does not own, and repeats that are not state transitions. Anything ambiguous wakes
// the agent — this function must never decide *whether the objective needs attention*,
// because that is the model's job and code cannot explain the reasoning afterwards.
//
// Pure, so the whole wake policy is testable as input→output with no process, no clock,
// and no broker.

import type { AgentId, UnitId } from "./types.js";

export type AgentEvent =
  /** A newly delegated agent, so it can plan its first move. */
  | { kind: "delegated" }
  /** Units reached the target of their last dispatched order. */
  | { kind: "arrived"; units: readonly UnitId[] }
  /** Units crossed below the envelope's battery reserve. */
  | { kind: "battery_below_reserve"; units: readonly UnitId[] }
  /** Telemetry aged past the staleness threshold. */
  | { kind: "telemetry_stale"; units: readonly UnitId[] }
  /** Link gone long enough to treat the unit as lost. */
  | { kind: "unit_lost"; units: readonly UnitId[] }
  /** The pilot took units back. */
  | { kind: "revoked"; units: readonly UnitId[] };

export type AgentState = "active" | "satisfied" | "error" | "ended";

export type AgentSnapshot = {
  id: AgentId;
  units: readonly UnitId[];
  state: AgentState;
  /** Event keys already acted on. Cleared whenever the agent issues a new order, because
   *  a new order makes every prior conclusion provisional again. */
  handled: ReadonlySet<string>;
};

/** Events that reach a satisfied agent, because they can contradict its conclusion. */
const CONTRADICTS_SATISFIED = new Set<AgentEvent["kind"]>([
  "battery_below_reserve",
  "telemetry_stale",
  "unit_lost",
  "revoked",
]);

/** Events never suppressed as repeats — each occurrence is new information. */
const NEVER_REPEATED = new Set<AgentEvent["kind"]>(["revoked", "unit_lost", "delegated"]);

const unitsOf = (event: AgentEvent): readonly UnitId[] =>
  event.kind === "delegated" ? [] : event.units;

/**
 * Stable identity for an event, order-independent so `[u-2,u-1]` matches `[u-1,u-2]`.
 *
 * Reads cleanly because it does not stay inside the code: it goes into the agent's own
 * prompt as "woken by …" and into the turn audit table.
 */
export function eventKey(event: AgentEvent): string {
  const units = [...unitsOf(event)].sort();
  return units.length > 0 ? `${event.kind}:${units.join(",")}` : event.kind;
}

export function shouldWake(agent: AgentSnapshot, event: AgentEvent): boolean {
  // An ended agent owns nothing. An errored one needs an operator, and waking it again
  // would just reproduce the error at the cost of another turn.
  if (agent.state === "ended" || agent.state === "error") return false;

  if (event.kind === "delegated") return true;

  // Revocation is exempt from the ownership filter, and must be: by the time the agent
  // is told, the units are already gone — that is what makes it news rather than an
  // observation. Testing ownership here would suppress precisely the event the agent
  // most needs. Routing a revocation to the right agent is the registry's job, and it
  // knows because it just took the units away.
  if (event.kind === "revoked") return true;

  const owned = new Set(agent.units);
  const touchesOwned = unitsOf(event).some((u) => owned.has(u));
  if (!touchesOwned) return false;

  if (agent.state === "satisfied" && !CONTRADICTS_SATISFIED.has(event.kind)) return false;

  if (NEVER_REPEATED.has(event.kind)) return true;
  return !agent.handled.has(eventKey(event));
}
