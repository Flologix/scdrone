// Approve or refuse one queued order.
//
// Approval re-plans and re-checks against the world as it is NOW (spec §4.3 amendment).
// The queue stores the Command — symbols — precisely so this is possible: approving means
// "yes, do this thing", not "yes, fly to these ninety-second-old coordinates".

import type { Order } from "@scdrone/commands";
import { executeOrder, getPool, loadPendingOrder, setApproval } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { decision?: string };
  const decision = body.decision;
  if (decision !== "approve" && decision !== "refuse") {
    return json({ error: "bad_decision", detail: "decision must be 'approve' or 'refuse'" }, 400);
  }

  const rt = await getRuntime();
  const pool = getPool(rt.config.databaseUrl);

  const pending = await loadPendingOrder(pool, id);
  if (!pending) return json({ error: "not_pending", detail: "already decided, or never queued" }, 404);

  if (decision === "refuse") {
    await setApproval(pool, id, "refused");
    return json({ id, decision: "refused" });
  }

  // Claim the entry before acting. Two operators clicking approve at once must produce
  // one dispatch, not two.
  const claimed = await setApproval(pool, id, "approved");
  if (!claimed) return json({ error: "already_decided" }, 409);

  const order: Order = {
    id: crypto.randomUUID(),
    command: pending.command,
    // The pilot is the issuer now: they took responsibility by approving it.
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const result = await executeOrder(order, await rt.envelope(), await rt.world(), {
    pool,
    publisher: rt.publisher,
    units: await rt.units(),
    commandPrefix: rt.config.commandPrefix,
    // The operator just supplied the authority this order was missing. It still faces
    // every hard limit — a `violate` stays refused.
    approved: true,
  });

  return json({
    id,
    decision: "approved",
    // The re-check may refuse it: the world moved while it waited.
    verdict: result.verdict.kind,
    dispatched: result.dispatched,
    ...(result.verdict.kind === "violate" ? { violations: result.verdict.violations } : {}),
    order_id: result.orderId,
  }, result.verdict.kind === "violate" ? 422 : 200);
}
