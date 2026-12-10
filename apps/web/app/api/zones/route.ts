// Zones: named areas on the map that tasks target. The operator draws them on the map
// (Z, click the corners, Enter); agents see them in get_fleet and name them in a survey.
//
//   GET  /api/zones                          every zone
//   POST /api/zones { name, polygon }        polygon: [[lat, lng], ...], three or more

import { getPool, insertZone } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  return Response.json({ zones: await rt.zones() });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { name?: unknown; polygon?: unknown };
  const rt = await getRuntime();
  try {
    const zone = await insertZone(getPool(rt.config.databaseUrl), String(body.name ?? ""), body.polygon);
    return Response.json({ zone }, { status: 201 });
  } catch (err) {
    // By name, not instanceof: Next bundles @scdrone/runtime once per route.
    if (err instanceof Error && err.name === "ZoneInvalid") return Response.json({ error: "bad_zone", detail: err.message }, { status: 400 });
    throw err;
  }
}

