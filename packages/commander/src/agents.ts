// The registry: live agents, who owns what, and which events are worth a turn.
//
// Turns run one at a time per agent through a promise chain rather than concurrently.
// Two turns for the same agent in flight together would race on `handled` and could
// issue contradictory orders to the same aircraft seconds apart.

import {
  claim, emptyOwnership, eventKey, ownerOf, release, releaseAgent, shouldWake,
  type AgentEvent, type AgentState, type Ownership, type UnitId, type WorldState,
} from "@scdrone/commands";
import type { Pool } from "pg";
import type { AgentRecord, TurnResult } from "./agentLoop.js";
import * as defaultStore from "./store.js";

export type LiveAgent = {
  id: string;
  units: UnitId[];
  objective: string;
  state: AgentState;
  handled: Set<string>;
  /** Most recent turn notes, surfaced to the operator. */
  notes: string[];
};

export type RegistryDeps = {
  pool: Pool;
  store: typeof defaultStore;
  world: () => Promise<WorldState>;
  runTurn: (agent: AgentRecord, event: AgentEvent) => Promise<TurnResult>;
};

export type DelegateResult =
  | { ok: true; agentId: string }
  | { ok: false; conflicts: Array<{ unitId: UnitId; ownedBy: string }> };

export class AgentRegistry {
  #ownership: Ownership = emptyOwnership();
  readonly #agents = new Map<string, LiveAgent>();
  /** Serialises turns per agent. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #deps: RegistryDeps;

  constructor(deps: RegistryDeps) {
    this.#deps = deps;
  }

  list(): LiveAgent[] {
    return [...this.#agents.values()];
  }

  ownerOfUnit(unitId: UnitId): string | null {
    return ownerOf(this.#ownership, unitId);
  }

  /** Unit → agent, for the map's ownership halos. */
  ownershipMap(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const agent of this.#agents.values()) {
      if (agent.state === "ended") continue;
      for (const unitId of agent.units) out[unitId] = agent.id;
    }
    return out;
  }

  async delegate(units: UnitId[], objective: string): Promise<DelegateResult> {
    // The id is generated here rather than by the database so the claim commits BEFORE
    // the first await. Checking availability, awaiting an INSERT, and then claiming
    // would let two concurrent delegations of the same unit both pass the check — and
    // the loser would leave an orphaned active row owning units it does not hold.
    const agentId = crypto.randomUUID();
    const claimed = claim(this.#ownership, agentId, units);
    if (!claimed.ok) return { ok: false, conflicts: claimed.conflicts };
    this.#ownership = claimed.ownership;

    try {
      await this.#deps.store.insertAgent(this.#deps.pool, { id: agentId, unitIds: units, objective });
    } catch (err) {
      // Hand the units back. A claim with no row behind it would strand them until restart.
      this.#ownership = releaseAgent(this.#ownership, agentId);
      throw err;
    }

    this.#agents.set(agentId, {
      id: agentId, units: [...units], objective, state: "active", handled: new Set(), notes: [],
    });
    this.#enqueue(agentId, { kind: "delegated" });
    return { ok: true, agentId };
  }

  /** Route detector output to whichever agents care. */
  async handleEvents(events: readonly AgentEvent[]): Promise<void> {
    for (const event of events) {
      for (const agent of this.#agents.values()) {
        if (shouldWake(agent, event)) this.#enqueue(agent.id, event);
      }
    }
  }

  /**
   * The pilot takes units back. Per §4.1 this is per-unit and immediate: ownership is
   * gone before the agent is told, so there is no window in which both believe they
   * command the aircraft.
   */
  async preempt(units: readonly UnitId[]): Promise<void> {
    const affected = new Map<string, UnitId[]>();
    for (const unitId of units) {
      const owner = ownerOf(this.#ownership, unitId);
      if (!owner) continue;
      const list = affected.get(owner) ?? [];
      list.push(unitId);
      affected.set(owner, list);
    }
    if (affected.size === 0) return;

    this.#ownership = release(this.#ownership, units);

    for (const [agentId, taken] of affected) {
      const agent = this.#agents.get(agentId);
      if (!agent) continue;
      const takenSet = new Set(taken);
      agent.units = agent.units.filter((u) => !takenSet.has(u));

      if (agent.units.length === 0) {
        // Nothing left to command. Ending is honest; a zero-unit agent would wake
        // forever and never be able to act.
        agent.state = "ended";
        agent.notes = ["all units revoked by pilot"];
        await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
          state: "ended", unitIds: [], detail: "all units revoked by pilot",
        });
        continue;
      }

      await this.#deps.store.updateAgent(this.#deps.pool, agentId, { unitIds: agent.units });
      this.#enqueue(agentId, { kind: "revoked", units: taken });
    }
  }

  /** Re-claim units for agents that were active when the process stopped. */
  async rehydrate(): Promise<void> {
    const rows = await this.#deps.store.loadActiveAgents(this.#deps.pool);
    for (const row of rows) {
      const claimed = claim(this.#ownership, row.id, row.unitIds);
      if (!claimed.ok) {
        console.error(`[commander] rehydrate: ${row.id} conflicts, skipping`, claimed.conflicts);
        continue;
      }
      this.#ownership = claimed.ownership;
      this.#agents.set(row.id, {
        id: row.id, units: [...row.unitIds], objective: row.objective,
        state: row.state, handled: new Set(), notes: [],
      });
    }
    // Deliberately no wake. §4.5 says agents resume from live telemetry, which means
    // waiting for the next real event rather than re-deciding against an unchanged world.
    if (rows.length > 0) console.log(`[commander] rehydrated ${rows.length} agent(s)`);
  }

  async release(agentId: string): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (!agent) return;
    this.#ownership = releaseAgent(this.#ownership, agentId);
    agent.state = "ended";
    agent.units = [];
    await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
      state: "ended", unitIds: [], detail: "released by operator",
    });
  }

  /** Resolve once every queued turn has finished. Tests and shutdown use this. */
  async drain(): Promise<void> {
    await Promise.all([...this.#queues.values()]);
  }

  #enqueue(agentId: string, event: AgentEvent): void {
    const prior = this.#queues.get(agentId) ?? Promise.resolve();
    const next = prior.then(() => this.#runOne(agentId, event)).catch((err) => {
      console.error(`[commander] turn failed for ${agentId}:`, err);
    });
    this.#queues.set(agentId, next);
  }

  async #runOne(agentId: string, event: AgentEvent): Promise<void> {
    const agent = this.#agents.get(agentId);
    if (!agent || agent.state === "ended" || agent.state === "error") return;
    // Re-check at run time: the queue may have been built before an earlier turn changed
    // the agent's state or fleet.
    if (!shouldWake(agent, event)) return;

    const result = await this.#deps.runTurn(
      { id: agent.id, units: [...agent.units], objective: agent.objective },
      event,
    );

    agent.state = result.state;
    agent.notes = result.notes;
    if (result.ordersIssued > 0) {
      // A new order makes every prior conclusion provisional, so previously handled
      // events become relevant again — arriving at the *new* target is real news.
      agent.handled.clear();
    } else {
      agent.handled.add(eventKey(event));
    }

    await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
      state: result.state,
      detail: result.notes.join(" · ").slice(0, 500) || null,
    });
  }
}
