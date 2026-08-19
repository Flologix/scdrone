// Release one agent: its units go back to the pilot.

import { releaseAgent } from "@/src/commander";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const status = await releaseAgent(id);
  return Response.json({ id, released: status === 200 }, { status });
}
