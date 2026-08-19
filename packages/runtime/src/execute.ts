// The one execution path. Every order in the system — pilot gesture, agent tool call,
// approved queue entry — passes through this function.
//
// It exists as a function rather than a convention because the commander process is a
// second caller. A convention would have been re-implemented there in good faith, and
// the resulting divergence would be invisible: both paths would work, and they would
// slowly stop agreeing about what is allowed.

import { check, type Envelope, type Order, type Verdict, type WorldState } from "@scdrone/commands";
import type { Pool } from "pg";
import { dispatch, type DispatchResult } from "./dispatch.js";
import type { Publisher } from "./mqttClient.js";
import { orderLogRow, writeOrder } from "./orders.js";
import type { UnitRecord } from "./registry.js";

export type ExecuteDeps = {
  pool: Pool;
  publisher: Publisher;
  units: readonly UnitRecord[];
  commandPrefix: string;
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

  let result: DispatchResult | null = null;
  if (verdict.kind === "pass") {
    result = await dispatch(order.command, verdict.targets, deps.units, deps.publisher, {
      commandPrefix: deps.commandPrefix,
    });
  }

  const dispatched = (result?.published.length ?? 0) > 0;
  // Refusals are audited too: "why did it not do that" is as important a question as
  // "why did it do that", and the agent's correction loop depends on the record.
  const orderId = await writeOrder(deps.pool, orderLogRow(order, verdict, dispatched));

  return {
    orderId,
    verdict,
    dispatched,
    published: result?.published ?? [],
    failed: result?.failed ?? [],
  };
}
