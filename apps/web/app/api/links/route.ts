// Connections to aircraft: serial ports, UDP listeners, TCP endpoints.
//
// The list lives in the database; the link service (packages/link, run by the desktop
// app) holds them open and reports back over MQTT. In the Docker stack there is no link
// service — MAVProxy relays instead — and `service` comes back false.

import { addLink, getPool, loadLinks } from "@scdrone/runtime";
import { parseUri } from "@scdrone/link/src/uri.js";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A status report older than this means the link service has stopped. */
const SERVICE_STALE_MS = 5_000;

export async function GET() {
  const rt = await getRuntime();
  const rows = await loadLinks(getPool(rt.config.databaseUrl)).catch(() => []);
  const status = rt.links.status();
  const live = status != null && Date.now() - status.at < SERVICE_STALE_MS;
  const byUri = new Map((live ? status.links : []).map((l) => [l.uri, l]));
  return Response.json({
    service: live,
    links: rows.map((r) => ({ id: r.id, uri: r.uri, enabled: r.enabled, status: byUri.get(r.uri) ?? null })),
    ports: rt.links.ports()?.ports ?? [],
  });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { uri?: unknown };
  const uri = typeof body.uri === "string" ? body.uri.trim() : "";
  try {
    parseUri(uri);
  } catch (err) {
    return Response.json({ error: "bad_uri", detail: err instanceof Error ? err.message : String(err) }, { status: 400 });
  }
  const rt = await getRuntime();
  const row = await addLink(getPool(rt.config.databaseUrl), uri);
  await rt.links.publish();
  return Response.json(row, { status: 201 });
}
