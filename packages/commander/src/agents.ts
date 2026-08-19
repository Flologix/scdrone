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
import { HISTORY_TURNS, type AgentRecord, type TurnRecord, type TurnResult } from "./agentLoop.js";
import * as defaultStore from "./store.js";

export type LiveAgent = {
  id: string;
  units: UnitId[];
  objective: string;
  state: AgentState;
  handled: Set<string>;
  /** Most recent turn notes, surfaced to the operator. */
  notes: string[];
  /** What the previous turn was woken by and what it ordered, for the repeat breaker. */
  lastTurn: { eventKey: string; orderKeys: string[] } | null;
  /** How many turns in a row have issued exactly this order. */
  repeatRun: number;
  /** Recent turns, oldest first. Given back to the agent so it can tell progress from
   *  repetition, and persisted so the same record survives a restart. */
  history: TurnRecord[];
};

export type RegistryDeps = {
  pool: Pool;
  store: typeof defaultStore;
  world: () => Promise<WorldState>;
  runTurn: (agent: AgentRecord, event: AgentEvent, history: readonly TurnRecord[]) => Promise<TurnResult>;
};

/** Identical orders in a row before an agent is treated as looping. Two is the fleet case
 *  — four aircraft arriving separately give four different wake events for what is really
 *  one repeated decision. */
const REPEAT_RUN_LIMIT = 2;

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
      id: agentId, units: [...units], objective, state: "active", handled: new Set(),
      notes: [], lastTurn: null, repeatRun: 0, history: [],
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
      // An active row owning nothing cannot act and never will. Ending it here beats
      // resurrecting something that will sit in the UI looking alive.
      if (row.unitIds.length === 0) {
        await this.#deps.store.updateAgent(this.#deps.pool, row.id, {
          state: "ended", detail: "rehydrated with no units — ended",
        });
        continue;
      }
      const claimed = claim(this.#ownership, row.id, row.unitIds);
      if (!claimed.ok) {
        console.error(`[commander] rehydrate: ${row.id} conflicts, skipping`, claimed.conflicts);
        continue;
      }
      this.#ownership = claimed.ownership;

      // Restore what it remembers doing. A restart that handed a flying agent amnesia
      // would have it re-derive the order it already issued — the runaway again, this
      // time triggered by a deploy.
      let history: TurnRecord[] = [];
      try {
        const stored = await this.#deps.store.loadRecentTurns(this.#deps.pool, row.id, HISTORY_TURNS);
        history = stored.map((t) => ({
          atMs: t.atMs, wokenBy: t.wokenBy, orderKeys: t.orderKeys,
          state: t.state, notes: t.notes ?? "",
        }));
      } catch (err) {
        console.error(`[commander] could not restore history for ${row.id}:`, err);
      }

      this.#agents.set(row.id, {
        id: row.id, units: [...row.unitIds], objective: row.objective,
        state: row.state, handled: new Set(), notes: [], lastTurn: null, repeatRun: 0, history,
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
      agent.history,
    );

    // Re-read rather than reuse `agent`: release() or preempt() may have ended it while
    // this turn was in flight, and writing the turn's state now would resurrect it.
    // (Re-reading also stops TypeScript narrowing the check away from the guard above,
    // which it would otherwise consider impossible — it cannot see the mutation.)
    const current = this.#agents.get(agentId);
    if (!current || current.state === "ended") return;

    // Repeat breaker. The signature of a runaway is narrow and worth matching exactly:
    // the *same event* answered with the *same order*, twice running. That is an agent
    // chasing an objective relative to its own position — "80 m north of where you are"
    // — which no position satisfies, so it re-orders on every arrival and flies until
    // the geofence stops it. Every individual order is legal, so nothing else objects.
    //
    // Matching on the order alone would be wrong: answering two different battery
    // warnings with two `halt`s is correct behaviour, not a loop.
    const key = eventKey(event);
    const last = agent.lastTurn;

    const sameOrderAsLast =
      last != null &&
      result.orderKeys.length > 0 &&
      result.orderKeys.length === last.orderKeys.length &&
      result.orderKeys.every((k, i) => k === last.orderKeys[i]);

    // Track how many turns in a row produced this exact order, whatever woke them.
    agent.repeatRun = sameOrderAsLast ? agent.repeatRun + 1 : 0;

    // Two ways to be looping, and a fleet only trips the second.
    //
    //  · Same event answered with the same order twice — the single-unit runaway.
    //  · The same order issued REPEAT_RUN_LIMIT turns running, regardless of event. With
    //    four aircraft every arrival is its own event key (`arrived:u-1`, `arrived:u-2`,
    //    …), so the first rule never matches and the whole fleet ran ~400 m downrange on
    //    five identical orders before a human stopped it.
    //
    // A patrol alternating between two waypoints never produces a run, so it is unaffected.
    const repeated =
      (sameOrderAsLast && last!.eventKey === key) || agent.repeatRun >= REPEAT_RUN_LIMIT;

    if (repeated) {
      agent.state = "error";
      agent.notes = [
        `issued the same order ${agent.repeatRun + 1} turns running (${result.orderKeys.join(", ")}) — the`,
        "objective may be relative to the units' own position, which no position satisfies.",
        "Stopped so it cannot keep flying. Release it, or re-delegate with a fixed objective.",
      ];
      await this.#deps.store.updateAgent(this.#deps.pool, agentId, {
        state: "error", detail: agent.notes.join(" ").slice(0, 500),
      });
      await this.#recordTurn(agent, key, result, "error");
      return;
    }

    agent.state = result.state;
    agent.notes = result.notes;
    agent.lastTurn = { eventKey: key, orderKeys: result.orderKeys };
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
    await this.#recordTurn(agent, key, result, result.state);
  }

  async #recordTurn(
    agent: LiveAgent,
    wokenBy: string,
    result: TurnResult,
    state: AgentState,
  ): Promise<void> {
    const record: TurnRecord = {
      atMs: Date.now(),
      wokenBy,
      orderKeys: result.orderKeys,
      state,
      notes: result.notes.join(" · ").slice(0, 300),
    };
    agent.history.push(record);
    // Bounded in memory; the table keeps the full run for anyone reading it later.
    if (agent.history.length > HISTORY_TURNS) agent.history.splice(0, agent.history.length - HISTORY_TURNS);

    try {
      await this.#deps.store.insertTurn(this.#deps.pool, {
        agentId: agent.id, wokenBy, orderKeys: result.orderKeys, state, notes: record.notes || null,
      });
    } catch (err) {
      // Losing the audit row must not take the agent down with it.
      console.error(`[commander] could not record turn for ${agent.id}:`, err);
    }
  }
}
