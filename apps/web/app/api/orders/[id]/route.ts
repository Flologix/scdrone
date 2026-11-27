// GET /api/orders/<id> — what an order has achieved so far, per unit.
//
// `?wait=<seconds>` holds the request until the order is done (every unit arrived,
// refused, superseded, timed out, or holding a continuous order) or the wait runs out,
// whichever is first. Capped so a forgotten client cannot hold a request forever.

import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_WAIT_S = 120;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const rt = await getRuntime();
  const wait = Math.min(Math.max(Number(new URL(req.url).searchParams.get("wait") ?? 0) || 0, 0), MAX_WAIT_S);
  const status = wait > 0 ? await rt.fleet.waitFor(id, wait * 1000) : rt.fleet.status(id);
  if (!status) {
    return Response.json(
      { error: "unknown_order", detail: "not tracked — never issued here, or aged out of memory (the audit log still has it)" },
      { status: 404 },
    );
  }
  return Response.json(status);
}
