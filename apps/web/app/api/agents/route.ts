// Proxy to the commander, so the browser never needs its token.

import { fetchAgents } from "@/src/commander";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(await fetchAgents());
}
