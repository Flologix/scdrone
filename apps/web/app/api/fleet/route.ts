// GET /api/fleet — who is flying what, right now.
//
// `controllers` lists each agent's live orders and the units under them; `ownership` is
// the same thing flattened to unit → agent, which is what the map's halos need. `agents`
// is every connected MCP agent, flying or not. `surveys` carries each running survey's
// lanes, so the map can draw what is flown and what is left.

import { connectedAgents } from "@/src/agents";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  const controllers = rt.fleet.controllers();
  const ownership: Record<string, string> = {};
  for (const c of controllers) for (const u of c.units) ownership[u.unitId] = c.agentId;
  return Response.json({ controllers, ownership, agents: connectedAgents(), tasks: rt.fleet.tasks(), surveys: rt.fleet.surveys() });
}
