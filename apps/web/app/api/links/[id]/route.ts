// Pausing and removing one connection.

import { deleteLink, getPool, setLinkEnabled } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { enabled?: unknown };
  if (typeof body.enabled !== "boolean") return Response.json({ error: "enabled_required" }, { status: 400 });
  const rt = await getRuntime();
  if (!(await setLinkEnabled(getPool(rt.config.databaseUrl), id, body.enabled))) {
    return Response.json({ error: "not_found" }, { status: 404 });
  }
  await rt.links.publish();
  return Response.json({ id, enabled: body.enabled });
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const rt = await getRuntime();
  if (!(await deleteLink(getPool(rt.config.databaseUrl), id))) return Response.json({ error: "not_found" }, { status: 404 });
  await rt.links.publish();
  return new Response(null, { status: 204 });
}
