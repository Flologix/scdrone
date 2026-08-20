// POST /api/command — the single entry point through which every order passes.
//
// The sequence is the architecture in miniature: parse → snapshot → check → dispatch →
// log. There is exactly one of these, which is what makes a second execution pipeline
// structurally impossible rather than merely discouraged.

import { parseToolCall, type Command, type Order } from "@scdrone/commands";
import { executeOrder, getPool } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";
import { preempt } from "@/src/commander";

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

  // §4.1 — the pilot always preempts. Ownership is released before the order goes out, so
  // there is no window in which an agent and the pilot both believe they command the unit.
  //
  // Deliberately before the envelope check, and therefore **even when the order is
  // refused**: it is the pilot's intent to take control that revokes, not the order's
  // success. Revoking only on `pass` would leave a refused order looking like a takeover
  // while the agent kept flying the aircraft, which is exactly the ambiguity "no
  // negotiation" exists to remove.
  await preempt(command.units);

  const rt = await getRuntime();
  const world = await rt.world();

  const order: Order = {
    id: crypto.randomUUID(),
    command,
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const result = await executeOrder(order, await rt.envelope(), world, {
    pool: getPool(rt.config.databaseUrl),
    publisher: rt.publisher,
    units: await rt.units(),
    commandPrefix: rt.config.commandPrefix,
  });
  const { verdict } = result;

  return json({
    order_id: result.orderId,
    verdict: verdict.kind,
    ...(verdict.kind === "violate" ? { violations: verdict.violations } : {}),
    ...(verdict.kind === "exceeds-authority" ? { reasons: verdict.reasons } : {}),
    published: result.published,
    failed: result.failed,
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
    units: world.units.map((u) => ({
      id: u.id, name: u.name, sysid: sysidById.get(u.id) ?? null, position: u.position,
      alt_rel_m: u.altRelM, battery_pct: u.batteryPct, armed: u.armed,
      telemetry_age_ms: u.lastTelemetryAt ? world.nowMs - u.lastTelemetryAt : null,
    })),
  });
}
