// The one execution path. Every order in the system — pilot gesture, agent tool call,
// approved queue entry — passes through this function.
//
// It exists as a function rather than a convention because there is more than one
// caller — pilot gestures, approvals, and MCP agents, all by way of the Fleet. A convention would have been re-implemented there in good faith, and
// the resulting divergence would be invisible: both paths would work, and they would
// slowly stop agreeing about what is allowed.

import { check, type Envelope, type Order, type Verdict, type WorldState } from "@scdrone/commands";
import type { Db } from "./db.js";
import { dispatch, type DispatchResult } from "./dispatch.js";
import type { Publisher } from "./mqttClient.js";
import { orderLogRow, writeOrder } from "./orders.js";
import type { UnitRecord } from "./registry.js";

export type ExecuteDeps = {
  pool: Db;
  publisher: Publisher;
  units: readonly UnitRecord[];
  commandPrefix: string;
  /**
   * An operator has already approved this order, so `exceeds-authority` dispatches
   * rather than queueing.
   *
   * Approval *is* the granting of authority — that is what the operator supplied by
   * clicking approve. Without this the approval path re-runs check(), sees the same
   * reason it was queued for, and writes another `pending` row: the queue spawns a new
   * entry every time it is approved and never drains.
   *
   * It grants authority, never safety. A `violate` is a hard limit and stays refused.
   */
  approved?: boolean;
};

export type ExecuteResult = {
  /** Row id in `orders`. Every call produces one, including refusals. */
  orderId: string;
  verdict: Verdict;
  dispatched: boolean;
  published: DispatchResult["published"];
  failed: DispatchResult["failed"];
};

export async function executeOrder(
  order: Order,
  envelope: Envelope,
  world: WorldState,
  deps: ExecuteDeps,
): Promise<ExecuteResult> {
  const verdict = check(order, envelope, world);

  // `exceeds-authority` means legal but beyond what was delegated — precisely the gap an
  // operator's approval fills. A `violate` is a hard limit and is never dispatched.
  const mayDispatch =
    verdict.kind === "pass" || (verdict.kind === "exceeds-authority" && deps.approved === true);

  let result: DispatchResult | null = null;
  if (mayDispatch) {
    result = await dispatch(order.command, verdict.targets, deps.units, deps.publisher, {
      commandPrefix: deps.commandPrefix,
    }, world);
  }

  const dispatched = (result?.published.length ?? 0) > 0;
  // Refusals are audited too: "why did it not do that" is as important a question as
  // "why did it do that", and the agent's correction loop depends on the record.
  const row = orderLogRow(order, verdict, dispatched);
  // An order that has already been decided must not re-enter the queue it just left.
  const orderId = await writeOrder(deps.pool, deps.approved ? { ...row, approval: null } : row);

  return {
    orderId,
    verdict,
    dispatched,
    published: result?.published ?? [],
    failed: result?.failed ?? [],
  };
}
