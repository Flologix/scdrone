// Exclusive unit→agent ownership.
//
// One owner per unit, enforced by the data structure rather than by discipline: a Map
// has exactly one value per key, so divided ownership is not representable. Two agents
// commanding one aircraft is the failure this prevents, and it is not a failure that
// announces itself — the aircraft simply obeys whichever order arrived last.
//
// Every operation returns a new map. The registry swaps the reference; nothing mutates
// shared state, so a claim that turns out to conflict leaves no partial effect behind.

import type { AgentId, UnitId } from "./types.js";

export type Ownership = ReadonlyMap<UnitId, AgentId>;

export type ClaimResult =
  | { ok: true; ownership: Ownership }
  | { ok: false; conflicts: Array<{ unitId: UnitId; ownedBy: AgentId }> };

export function emptyOwnership(): Ownership {
  return new Map();
}

/**
 * Claim units for an agent. All or nothing: if any unit belongs to a different agent
 * the whole claim is refused, because an agent that half-owns its fleet cannot reason
 * about its own objective.
 *
 * Re-claiming units the agent already owns succeeds — that is what rehydration after a
 * restart does.
 */
export function claim(
  ownership: Ownership,
  agentId: AgentId,
  units: readonly UnitId[],
): ClaimResult {
  const conflicts: Array<{ unitId: UnitId; ownedBy: AgentId }> = [];
  for (const unitId of units) {
    const owner = ownership.get(unitId);
    if (owner != null && owner !== agentId) conflicts.push({ unitId, ownedBy: owner });
  }
  if (conflicts.length > 0) return { ok: false, conflicts };

  const next = new Map(ownership);
  for (const unitId of units) next.set(unitId, agentId);
  return { ok: true, ownership: next };
}

/** Release specific units, whoever owns them. This is what pilot preemption calls. */
export function release(ownership: Ownership, units: readonly UnitId[]): Ownership {
  const next = new Map(ownership);
  for (const unitId of units) next.delete(unitId);
  return next;
}

/** Release everything one agent holds. */
export function releaseAgent(ownership: Ownership, agentId: AgentId): Ownership {
  const next = new Map(ownership);
  for (const [unitId, owner] of ownership) if (owner === agentId) next.delete(unitId);
  return next;
}

export function ownerOf(ownership: Ownership, unitId: UnitId): AgentId | null {
  return ownership.get(unitId) ?? null;
}

export function unitsOwnedBy(ownership: Ownership, agentId: AgentId): UnitId[] {
  const out: UnitId[] = [];
  for (const [unitId, owner] of ownership) if (owner === agentId) out.push(unitId);
  return out;
}
