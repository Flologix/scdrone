// The order audit log.
//
// Non-negotiable for supervise-by-exception: it records what was approved, what
// auto-passed, and what each agent actually did. It is also the primary tool for
// answering "why did it do that" after the fact.
//
// Row construction is a pure function so it is testable without a database;
// `writeOrder` is the only part that does I/O.

import type { Pool } from "pg";
import type { Issuer, Order, UnitTarget, Verdict, Violation } from "@scdrone/commands";

export type OrderRow = {
  command: Order["command"];
  issuedBy: Issuer;
  verdict: Verdict["kind"];
  violations: Violation[];
  targets: UnitTarget[];
  dispatched: boolean;
  /** Null unless the order needs an operator. The audit log is the approval queue. */
  approval: "pending" | null;
};

export function orderLogRow(order: Order, verdict: Verdict, dispatched: boolean): OrderRow {
  // `violate` calls them violations, `exceeds-authority` calls them reasons. Both are
  // the same shape and both belong in the same column — the verdict already records
  // which kind it was.
  const violations =
    verdict.kind === "violate" ? verdict.violations
    : verdict.kind === "exceeds-authority" ? verdict.reasons
    : [];
  const targets = verdict.kind === "violate" ? [] : verdict.targets;

  return {
    command: order.command,
    issuedBy: order.issuedBy,
    verdict: verdict.kind,
    violations,
    targets,
    dispatched,
    // An order beyond delegated authority is legal but unapproved, so it waits for an
    // operator. A `violate` is not queued: a hard-limit breach is refused, never deferred.
    approval: verdict.kind === "exceeds-authority" ? "pending" : null,
  };
}

export async function writeOrder(pool: Pool, row: OrderRow): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO orders (command, issued_by, verdict, violations, targets, dispatched, approval)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [
      JSON.stringify(row.command),
      JSON.stringify(row.issuedBy),
      row.verdict,
      JSON.stringify(row.violations),
      JSON.stringify(row.targets),
      row.dispatched,
      row.approval,
    ],
  );
  return rows[0]!.id;
}

export type PendingOrder = {
  id: string;
  command: Order["command"];
  issuedBy: Issuer;
  violations: Violation[];
  issuedAt: string;
};

/** Decide a queued order. Only an exceeds-authority order is ever pending. */
export async function setApproval(
  pool: Pool,
  orderId: string,
  approval: "approved" | "refused",
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE orders SET approval = $2 WHERE id = $1 AND approval = 'pending'`,
    [orderId, approval],
  );
  // Zero rows means it was already decided, or never pending. The caller reports a
  // conflict rather than silently approving something twice.
  return (rowCount ?? 0) > 0;
}

type PendingDbRow = {
  id: string; command: Order["command"]; issued_by: Issuer;
  violations: Violation[]; issued_at: Date;
};

const toPending = (r: PendingDbRow): PendingOrder => ({
  id: r.id, command: r.command, issuedBy: r.issued_by,
  violations: r.violations, issuedAt: r.issued_at.toISOString(),
});

export async function loadPendingOrders(pool: Pool, limit = 20): Promise<PendingOrder[]> {
  const { rows } = await pool.query<PendingDbRow>(
    `SELECT id, command, issued_by, violations, issued_at FROM orders
     WHERE approval = 'pending' ORDER BY issued_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map(toPending);
}

export async function loadPendingOrder(pool: Pool, orderId: string): Promise<PendingOrder | null> {
  const { rows } = await pool.query<PendingDbRow>(
    `SELECT id, command, issued_by, violations, issued_at FROM orders
     WHERE id = $1 AND approval = 'pending'`,
    [orderId],
  );
  const r = rows[0];
  return r ? toPending(r) : null;
}

export type LoggedOrder = {
  id: string;
  command: Order["command"];
  issuedBy: Issuer;
  verdict: Verdict["kind"];
  violations: Violation[];
  dispatched: boolean;
  approval: string | null;
  issuedAt: string;
};

/**
 * The flight log: every order, in the order it happened, whoever issued it.
 *
 * This is the record that answers "why did it do that" — and just as often "why did it
 * NOT do that", since refusals are logged too. Reads from `orders` directly rather than
 * keeping a second history, so what the operator sees is what was actually recorded.
 */
export async function loadRecentOrders(pool: Pool, limit = 40): Promise<LoggedOrder[]> {
  const { rows } = await pool.query<{
    id: string; command: Order["command"]; issued_by: Issuer; verdict: Verdict["kind"];
    violations: Violation[]; dispatched: boolean; approval: string | null; issued_at: Date;
  }>(
    `SELECT id, command, issued_by, verdict, violations, dispatched, approval, issued_at
     FROM orders ORDER BY issued_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((r) => ({
    id: r.id, command: r.command, issuedBy: r.issued_by, verdict: r.verdict,
    violations: r.violations, dispatched: r.dispatched, approval: r.approval,
    issuedAt: r.issued_at.toISOString(),
  }));
}
