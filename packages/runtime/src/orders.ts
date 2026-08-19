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
  };
}

export async function writeOrder(pool: Pool, row: OrderRow): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO orders (command, issued_by, verdict, violations, targets, dispatched)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      JSON.stringify(row.command),
      JSON.stringify(row.issuedBy),
      row.verdict,
      JSON.stringify(row.violations),
      JSON.stringify(row.targets),
      row.dispatched,
    ],
  );
  return rows[0]!.id;
}
