// Durability. Delegations outlive the process, because a commander restart with three
// aircraft in the air must not turn them into unowned units mid-flight.

import type { Pool } from "pg";
import type { AgentState } from "@scdrone/commands";

export type AgentRow = {
  id: string;
  unitIds: string[];
  objective: string;
  state: AgentState;
  detail: string | null;
};

type DbRow = { id: string; unit_ids: string[]; objective: string; state: AgentState; detail: string | null };

const toAgentRow = (r: DbRow): AgentRow => ({
  id: r.id, unitIds: r.unit_ids, objective: r.objective, state: r.state, detail: r.detail,
});

export async function insertAgent(
  pool: Pool,
  agent: { id: string; unitIds: string[]; objective: string },
): Promise<AgentRow> {
  // The caller supplies the id rather than letting the database generate it, so that
  // ownership can be claimed before this await. See AgentRegistry.delegate.
  const { rows } = await pool.query<DbRow>(
    `INSERT INTO agents (id, unit_ids, objective, state) VALUES ($1, $2, $3, 'active')
     RETURNING id, unit_ids, objective, state, detail`,
    [agent.id, agent.unitIds, agent.objective],
  );
  return toAgentRow(rows[0]!);
}

export async function updateAgent(
  pool: Pool,
  id: string,
  patch: { state?: AgentState; unitIds?: string[]; detail?: string | null },
): Promise<void> {
  await pool.query(
    `UPDATE agents SET
       state      = COALESCE($2, state),
       unit_ids   = COALESCE($3, unit_ids),
       detail     = COALESCE($4, detail),
       updated_at = now()
     WHERE id = $1`,
    [id, patch.state ?? null, patch.unitIds ?? null, patch.detail ?? null],
  );
}

export async function loadActiveAgents(pool: Pool): Promise<AgentRow[]> {
  const { rows } = await pool.query<DbRow>(
    `SELECT id, unit_ids, objective, state, detail FROM agents WHERE state = 'active'
     ORDER BY created_at`,
  );
  return rows.map(toAgentRow);
}

export type TurnRow = {
  agentId: string;
  wokenBy: string;
  orderKeys: string[];
  state: AgentState;
  notes: string | null;
};

/**
 * Record one turn, including turns that issued nothing.
 *
 * `orders` records what was done; this records what was considered. A turn that woke,
 * looked and correctly declined to act leaves no order behind, so without this row there
 * is no evidence it happened — which makes this the table to mine when asking why an
 * agent behaved as it did.
 */
export async function insertTurn(pool: Pool, row: TurnRow): Promise<void> {
  await pool.query(
    `INSERT INTO agent_turns (agent_id, woken_by, order_keys, state, notes)
     VALUES ($1, $2, $3, $4, $5)`,
    [row.agentId, row.wokenBy, row.orderKeys, row.state, row.notes],
  );
}

export type StoredTurn = TurnRow & { atMs: number };

/** Recent turns for one agent, oldest first — the order the prompt wants them in. */
export async function loadRecentTurns(pool: Pool, agentId: string, limit: number): Promise<StoredTurn[]> {
  const { rows } = await pool.query<{
    woken_by: string; order_keys: string[]; state: AgentState; notes: string | null; created_at: Date;
  }>(
    `SELECT woken_by, order_keys, state, notes, created_at FROM agent_turns
     WHERE agent_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [agentId, limit],
  );
  return rows
    .map((r) => ({
      agentId, wokenBy: r.woken_by, orderKeys: r.order_keys,
      state: r.state, notes: r.notes, atMs: r.created_at.getTime(),
    }))
    .reverse();
}
