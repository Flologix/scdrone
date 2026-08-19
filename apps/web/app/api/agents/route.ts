// Proxy to the commander, so the browser never needs its token.

import { delegate, fetchAgents } from "@/src/commander";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(await fetchAgents());
}

/** Delegate a group of units to a new agent. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { units?: unknown; objective?: unknown };
  const units = Array.isArray(body.units) ? body.units.filter((u): u is string => typeof u === "string") : [];
  const objective = typeof body.objective === "string" ? body.objective.trim() : "";
  if (units.length === 0) return Response.json({ error: "units_required" }, { status: 400 });
  if (!objective) return Response.json({ error: "objective_required" }, { status: 400 });

  const r = await delegate(units, objective);
  return Response.json(r.body, { status: r.status });
}
