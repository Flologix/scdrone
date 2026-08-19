// The flight log. Every order, refusals included.

import { getPool, loadRecentOrders } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  const orders = await loadRecentOrders(getPool(rt.config.databaseUrl), 40);
  return Response.json({
    orders: orders.map((o) => ({
      id: o.id,
      command: o.command,
      issued_by: o.issuedBy,
      verdict: o.verdict,
      reasons: o.violations,
      dispatched: o.dispatched,
      approval: o.approval,
      issued_at: o.issuedAt,
    })),
  });
}
