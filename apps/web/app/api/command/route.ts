// POST /api/command — the single entry point through which every order passes.
//
// The sequence is the architecture in miniature: parse → snapshot → check → dispatch →
// log. There is exactly one of these, which is what makes a second execution pipeline
// structurally impossible rather than merely discouraged.

import { parseToolCall, rolesOf, type Command, type Order } from "@scdrone/commands";
import { getRuntime } from "@/src/runtime";

// Next.js reads these two exported names specifically. `runtime` is why the import
// above is aliased to `getRuntime` — the route segment config owns that identifier.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  /** Either a full Command… */
  command?: Command;
  /** …or a model-style tool call, which is parsed into one. */
  tool?: { name: string; args: Record<string, unknown> };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  let command: Command;
  try {
    if (body.tool) command = parseToolCall(body.tool.name, body.tool.args);
    else if (body.command) command = body.command;
    else return json({ error: "missing_command", detail: "send `command` or `tool`" }, 400);
  } catch (err) {
    // A malformed tool call comes back as a readable message, because the caller is
    // often a language model that can correct itself from it.
    return json({ error: "bad_tool_call", detail: String(err instanceof Error ? err.message : err) }, 400);
  }

  // §4.1 — the pilot always preempts. There is no separate preemption step any more: the
  // Fleet gives every unit to the latest order that reaches it, so a pilot order simply
  // supersedes whatever an agent had it doing — orbit and follow included.
  const rt = await getRuntime();

  const order: Order = {
    id: crypto.randomUUID(),
    command,
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const result = await rt.fleet.execute(order);
  const { verdict } = result;

  return json({
    order_id: result.orderId,
    verdict: verdict.kind,
    ...(verdict.kind === "violate" ? { violations: verdict.violations } : {}),
    ...(verdict.kind === "exceeds-authority" ? { reasons: verdict.reasons } : {}),
    // Where the planner sent each unit. The same values the ghost preview draws, returned
    // so a caller can check arrival against the plan rather than re-deriving it.
    targets: verdict.kind === "violate" ? [] : verdict.targets,
    published: result.published,
    failed: result.failed,
    // Per-unit progress from here on: GET /api/orders/<order_id>.
    status: result.status,
  }, verdict.kind === "pass" ? 200 : 422);
}

/** GET /api/command — the current world, for eyeballing what the planner sees. */
export async function GET() {
  const rt = await getRuntime();
  // The map speaks MAVLink sysids; WorldState's Unit does not carry one, so the
  // registry records are joined in to give the browser both halves of the mapping.
  const [world, units] = await Promise.all([rt.world(), rt.units()]);
  const sysidById = new Map(units.map((u) => [u.id, u.sysid]));
  return json({
    now: world.nowMs,
    units: world.units.map((u) => {
      const sysid = sysidById.get(u.id) ?? null;
      // Fields the planner does not use but a supervisor does — heading for look_at, mode
      // to see what the autopilot is actually doing — come straight from the cache.
      const s = sysid == null ? null : rt.cache.get(sysid);
      return {
        id: u.id, name: u.name, sysid, position: u.position,
        vehicle_class: u.vehicleClass, loadout: u.loadout ?? [], roles: rolesOf(u.loadout ?? []),
        alt_rel_m: u.altRelM, battery_pct: u.batteryPct, armed: u.armed,
        heading_deg: s?.headingDeg ?? null, speed_mps: s?.speedMps ?? null,
        velocity_enu: s?.velocityENU ?? null, mode: s?.mode ?? null, ekf_ok: s?.ekfOk ?? null,
        gps_fix: s?.gpsFix ?? null, gps_sats: s?.gpsSats ?? null, prearm_ok: s?.prearmOk ?? null,
        // The order currently responsible for this unit, for GET /api/orders/<id>.
        order_id: rt.fleet.ownerOf(u.id),
        telemetry_age_ms: u.lastTelemetryAt ? world.nowMs - u.lastTelemetryAt : null,
      };
    }),
  });
}
