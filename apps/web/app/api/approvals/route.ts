// The approval queue. Reads straight from the audit log — an order awaiting an operator
// is an `orders` row with verdict `exceeds-authority` and approval `pending`, which is
// why approving something can never fail to be recorded.

import { getPool, loadPendingOrders } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  const pending = await loadPendingOrders(getPool(rt.config.databaseUrl));
  return Response.json({
    pending: pending.map((p) => ({
      id: p.id,
      command: p.command,
      issued_by: p.issuedBy,
      reasons: p.violations,
      issued_at: p.issuedAt,
    })),
  });
}
