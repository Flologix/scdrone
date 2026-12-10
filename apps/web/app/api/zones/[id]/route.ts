// DELETE /api/zones/<id>. A survey already flying it keeps its lanes; the zone is only
// how an order names an area, and the job was planned when the order was issued.

import { deleteZone, getPool } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const rt = await getRuntime();
  const gone = await deleteZone(getPool(rt.config.databaseUrl), id);
  return gone ? new Response(null, { status: 204 }) : Response.json({ error: "unknown_zone" }, { status: 404 });
}
