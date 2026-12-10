// The MCP surface — how an external agent flies the fleet.
//
// Agents used to live in-process (packages/commander, a local 7B on vLLM). They are now
// whatever connects here: Claude Code, Marv, anything that speaks MCP. Nothing about
// safety moved. Every tool call becomes an Order issued by `agent:mcp:<client>` and goes
// through the Fleet, which goes through executeOrder() — the envelope, the approval queue
// and the audit log apply exactly as they did to the commander.
//
// The verb tools are generated from commandTools(), the same generator the commander
// used, so the MCP schema cannot drift from the Command type.
//
// What an agent gets that the commander never had: an answer to "did it happen?". Order
// progress is decided by code from telemetry (arrived / rejected / timed out), so the
// agent never has to judge for itself whether an objective is met — the commander's
// measured failure mode.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { commandTools, distanceMeters, isVerb, laneSpacingM, parseToolCall, rolesOf, surveyLanes, SURVEY_DEFAULT_ALT_M, type Order, type Zone } from "@scdrone/commands";
import { UnitsHeld, type OrderStatus } from "@scdrone/runtime";
import { getRuntime } from "./runtime";
import { callSetupTool, isSetupTool, setupTools } from "./mcpSetup";
import { agentSeen } from "./agents";

// Under the 60 s request timeout most MCP clients default to, so a waiting call always
// answers before the client gives up on it. Longer waits are a second get_order.
const MAX_WAIT_S = 50;

type Json = Record<string, unknown>;

const WAIT_PROP = {
  type: "number",
  description: `Optional. Seconds to wait for the order to finish (arrive, be refused, or settle into a held orbit/follow) before replying, up to ${MAX_WAIT_S}. Omit to reply as soon as it is sent.`,
};

const UNITS_NOTE = " Units may be named by id or by name (e.g. \"SITL-1\"); get_fleet lists both.";

function tools() {
  const verbs = commandTools().map((t) => ({
    name: t.function.name,
    description: t.function.description + UNITS_NOTE +
      " Returns an order_id; progress is tracked per unit (sent → accepted → arrived, or rejected / timeout).",
    inputSchema: {
      type: "object" as const,
      properties: { ...t.function.parameters.properties, wait_s: WAIT_PROP },
      required: t.function.parameters.required,
      additionalProperties: false,
    },
  }));
  return [
    {
      name: "get_fleet",
      description:
        "Every aircraft with live telemetry: id, name, position, altitude above home, heading, speed, battery, armed, flight mode, GPS fix, telemetry age, loadout and roles (a surveyor can survey), and which order currently owns it. Also the zones drawn on the map (what survey targets), the site's safety envelope (home, geofence radius, altitude ceiling, minimum spacing, battery reserve) and any orbit/follow/survey being held. Call this first.",
      inputSchema: { type: "object" as const, properties: {}, additionalProperties: false },
    },
    {
      name: "get_order",
      description:
        "Progress of an order you issued, per unit: sent, accepted, arrived, active (holding an orbit/follow), rejected (with the autopilot's reason), refused (safety envelope), queued (awaiting operator approval), superseded (a later order took the unit), stopped, or timeout. `done` is true when nothing further will change.",
      inputSchema: {
        type: "object" as const,
        properties: { order_id: { type: "string", description: "The order_id a command tool returned." }, wait_s: WAIT_PROP },
        required: ["order_id"],
        additionalProperties: false,
      },
    },
    ...verbs,
    ...setupTools(),
  ];
}

const text = (body: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/** A status, with unit ids joined to names so an agent can read it without a lookup. */
function present(status: OrderStatus, names: Map<string, string>): Json {
  return {
    order_id: status.orderId,
    verb: status.command.verb,
    verdict: status.verdict,
    done: status.done,
    ...(status.progress ? { progress: `${status.progress.done} of ${status.progress.total} ${status.progress.of}${status.progress.skipped ? `, ${status.progress.skipped} skipped` : ""}` } : {}),
    units: status.units.map((u) => ({
      id: u.unitId, name: names.get(u.unitId) ?? u.unitId, state: u.state,
      ...(u.detail ? { detail: u.detail } : {}),
      ...(u.distanceM != null ? { distance_to_target_m: u.distanceM } : {}),
      ...(u.stale ? { telemetry: "stale" } : {}),
    })),
    ...(status.events.length ? { autopilot: status.events.slice(-8).map((e) => `${names.get(e.unitId) ?? e.unitId}: ${e.text}`) } : {}),
  };
}

const waitSeconds = (v: unknown) => Math.min(Math.max(typeof v === "number" ? v : 0, 0), MAX_WAIT_S);

/** A fresh MCP server for one session. `agentName` is resolved lazily from the client's handshake. */
export function createMcpServer(agentOverride: string | null, sessionId: () => string | undefined = () => undefined): Server {
  const server = new Server(
    { name: "scdrone", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "scdrone flies a fleet of real (or simulated) aircraft. To set aircraft up: list_connections, connect (with wait_s), then preflight. You cannot change the safety envelope — ask the operator. Call get_fleet before flying. Every order is checked against a safety envelope and may be refused or queued for a human operator; a pilot can take any unit back at any time, which shows up as `superseded`. Prefer `move` (bearing + distance) to computing coordinates yourself. Use wait_s, or get_order, to learn whether an order actually happened instead of assuming it did.",
    },
  );

  const agentId = () => `mcp:${agentOverride ?? server.getClientVersion()?.name ?? "anonymous"}`;

  // Seen on connect and on every call, so the map's Agents panel shows an agent that is
  // connected but not flying anything yet (agents.ts).
  const seen = () => agentSeen(agentId(), sessionId());
  server.oninitialized = seen;

  server.setRequestHandler(ListToolsRequestSchema, async () => { seen(); return { tools: tools() }; });

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    seen();
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Json;
    if (isSetupTool(name)) {
      const r = await callSetupTool(name, args, agentId());
      return text(r.body, r.isError === true);
    }

    const rt = await getRuntime();
    const registry = await rt.units();
    const names = new Map(registry.map((u) => [u.id, u.name]));

    if (name === "get_fleet") {
      const [world, env] = await Promise.all([rt.world(), rt.envelope()]);
      const sysidOf = new Map(registry.map((u) => [u.id, u.sysid]));
      const owners = new Map(rt.fleet.controllers().flatMap((c) => c.units.map((u) => [u.unitId, c.agentId] as const)));
      const units = world.units
        .filter((u) => u.position && world.nowMs - u.lastTelemetryAt < 10_000)
        .map((u) => {
          const sysid = sysidOf.get(u.id);
          const s = sysid == null ? null : rt.cache.get(sysid);
          return {
            id: u.id, name: u.name, sysid,
            lat: u.position!.lat, lng: u.position!.lng, alt_rel_m: round(u.altRelM, 1),
            heading_deg: s?.headingDeg ?? null, speed_mps: s?.speedMps != null ? round(s.speedMps, 1) : null,
            battery_pct: u.batteryPct, armed: u.armed, mode: s?.mode ?? null,
            gps_fix: s?.gpsFix ?? null, gps_sats: s?.gpsSats ?? null, ekf_ok: s?.ekfOk ?? null,
            // The autopilot's own "would arm": check this before a takeoff on the ground.
            ready_to_arm: s?.prearmOk ?? null,
            telemetry_age_ms: world.nowMs - u.lastTelemetryAt,
            loadout: u.loadout ?? [], roles: rolesOf(u.loadout ?? []),
            order_id: rt.fleet.ownerOf(u.id),
            controlled_by: owners.get(u.id) ?? null,
          };
        });
      const zones = (world.zones ?? []).map(describeZone);
      const silent = registry.filter((r) => !units.some((u) => u.id === r.id)).map((r) => r.name);
      return text({
        you_are: agentId(),
        units,
        ...(silent.length ? { registered_but_silent: silent } : {}),
        zones,
        envelope: {
          home: env.home, geofence_radius_m: env.geofenceRadiusM, alt_ceiling_m: env.altCeilingM,
          alt_floor_m: env.altFloorM, min_spacing_m: env.minSpacingM,
          battery_reserve_pct: env.batteryReservePct, battery_floor_pct: env.batteryFloorPct,
          max_units_per_order: env.maxUnitsPerAgent,
        },
        holding: rt.fleet.tasks(),
      });
    }

    if (name === "get_order") {
      const id = typeof args.order_id === "string" ? args.order_id : "";
      const wait = waitSeconds(args.wait_s);
      const status = wait > 0 ? await rt.fleet.waitFor(id, wait * 1000) : rt.fleet.status(id);
      if (!status) return text({ error: "unknown_order", order_id: id }, true);
      return text(present(status, names));
    }

    if (!isVerb(name)) return text({ error: "unknown_tool", tool: name }, true);

    // Names are friendlier than UUIDs for a model to carry between calls. Resolve them
    // here, at the edge, so the Command itself still carries only ids.
    const byName = new Map(registry.map((u) => [u.name.toLowerCase(), u.id]));
    const resolve = (v: unknown) => (typeof v === "string" ? byName.get(v.toLowerCase()) ?? v : v);
    const { wait_s, ...rest } = args;
    const callArgs: Json = { ...rest };
    if (Array.isArray(rest.units)) callArgs.units = rest.units.map(resolve);
    if (typeof rest.target === "string") callArgs.target = resolve(rest.target);

    let command;
    try {
      command = parseToolCall(name, callArgs);
    } catch (err) {
      return text({ error: "bad_arguments", detail: err instanceof Error ? err.message : String(err) }, true);
    }

    const order: Order = {
      id: crypto.randomUUID(),
      command,
      issuedBy: { kind: "agent", agentId: agentId() },
      issuedAt: Date.now(),
    };
    let result;
    try {
      result = await rt.fleet.execute(order);
    } catch (err) {
      if (!UnitsHeld.is(err)) throw err;
      return text({
        error: "units_held",
        detail: err.held.map((h) => `${names.get(h.unitId) ?? h.unitId} is being flown by ${h.agentId}`),
        note: "Another agent is flying these. They become free when its order finishes, or when the operator takes them back.",
      }, true);
    }
    const v = result.verdict;
    const wait = waitSeconds(wait_s);
    const status = wait > 0 && result.dispatched
      ? (await rt.fleet.waitFor(result.orderId, wait * 1000)) ?? result.status
      : result.status;

    const body: Json = {
      ...present(status, names),
      ...(v.kind === "violate" ? { refused_because: v.violations.map((x) => x.message) } : {}),
      ...(v.kind === "exceeds-authority"
        ? { queued_for_operator: v.reasons.map((x) => x.message), note: "A human must approve this in the scdrone map before it flies. Poll get_order." }
        : {}),
      ...(result.failed.length ? { failed: result.failed.map((f) => `${names.get(f.unitId) ?? f.unitId}: ${f.error}`) } : {}),
    };
    const bad = v.kind === "violate" || status.units.some((u) => u.state === "rejected" || u.state === "failed");
    return text(body, bad);
  });

  return server;
}

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

/**
 * A zone as an agent needs it: its name, roughly where and how big, and what a survey of
 * it would take — enough to choose an altitude without seeing the map. No corner list:
 * the agent names zones, it never draws them.
 */
function describeZone(z: Zone) {
  const lats = z.polygon.map((p) => p.lat);
  const lngs = z.polygon.map((p) => p.lng);
  const c = { lat: lats.reduce((a, b) => a + b, 0) / lats.length, lng: lngs.reduce((a, b) => a + b, 0) / lngs.length };
  const ns = distanceMeters(Math.min(...lats), c.lng, Math.max(...lats), c.lng);
  const ew = distanceMeters(c.lat, Math.min(...lngs), c.lat, Math.max(...lngs));
  let lanes = 0;
  try { lanes = surveyLanes(z.polygon, laneSpacingM(SURVEY_DEFAULT_ALT_M)).length; } catch { /* a degenerate zone has none */ }
  return {
    name: z.name, center: { lat: round(c.lat, 6), lng: round(c.lng, 6) },
    extent_m: { north_south: Math.round(ns), east_west: Math.round(ew) },
    [`survey_lanes_at_${SURVEY_DEFAULT_ALT_M}m`]: lanes,
  };
}
