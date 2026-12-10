// MCP setup tools: what an agent needs to get aircraft connected and ready, beside the
// verbs that fly them (mcp.ts). "Connect the radio on USB and get the drones ready" is
// list_connections → connect → preflight, with no human typing a port name.
//
// What an agent may NOT do here is as deliberate as what it may:
//
//   * Change the safety envelope. That is an operator act (db/init.sql, site_config): a
//     model must not be able to loosen its own limits. Read it with get_fleet.
//   * Cut the link to an aircraft in the air. Losing the GCS link trips the aircraft's
//     failsafe, so disconnecting one that is flying is the operator's call.
//
// Like order progress, "did it work?" is answered by code: connect can wait until the
// link is open and aircraft have answered, and preflight is a verdict from telemetry.

import { parseUri } from "@scdrone/link/src/uri.js";
import { isLoadoutItem, LOADOUT_ITEMS, rolesOf, type VehicleClass } from "@scdrone/commands";
import {
  addLink, deleteLink, getPool, insertUnit, loadLinks, preflight, setLinkEnabled, updateUnit, UnitConflict,
} from "@scdrone/runtime";
import { getRuntime, type LinkStatus } from "./runtime";

type Json = Record<string, unknown>;
type Result = { body: unknown; isError?: boolean };

const CLASSES: VehicleClass[] = ["multicopter", "rover", "fixed_wing"];
/** A link status older than this means the link service is not running. */
const SERVICE_STALE_MS = 5_000;
const MAX_WAIT_S = 50;
/** An armed aircraft above this is flying, as the battery watchdog judges it. */
const AIRBORNE_M = 1;

const obj = (properties: Json, required: string[] = []) => ({
  type: "object" as const, properties, required, additionalProperties: false,
});

export function setupTools() {
  return [
    {
      name: "list_connections",
      description:
        "How aircraft are reached: every connection (serial port, UDP listener, TCP endpoint) with its state, the MAVLink system ids heard on it, and traffic; plus the serial ports on this computer that could be connected. Start here when asked to set up radios or find a drone.",
      inputSchema: obj({}),
    },
    {
      name: "connect",
      description:
        "Open a connection to one or more aircraft. `uri` forms: a serial port with baud (\"/dev/ttyUSB0:57600\" for a SiK/LoRa radio, \":115200\" for a flight controller on USB, \"COM3:57600\" on Windows), \"udpin:0.0.0.0:14550\" to listen for aircraft or a MANET/mesh radio sending UDP, \"tcp:host:port\" for a Wi-Fi bridge or simulator. Aircraft heard on it register themselves. Pass wait_s to wait until it is open and aircraft have answered — if bytes arrive but no aircraft does, the baud rate is usually wrong.",
      inputSchema: obj({
        uri: { type: "string", description: "Connection string, as above." },
        wait_s: { type: "number", description: `Optional. Seconds to wait for aircraft to answer, up to ${MAX_WAIT_S}.` },
      }, ["uri"]),
    },
    {
      name: "disconnect",
      description:
        "Remove a connection, or pause it (keep it listed, closed). Refused while an aircraft on it is in the air — losing its link trips its failsafe; the operator decides that.",
      inputSchema: obj({
        uri: { type: "string", description: "The connection's uri, as list_connections shows it." },
        pause: { type: "boolean", description: "Optional. true pauses it instead of removing it." },
      }, ["uri"]),
    },
    {
      name: "add_aircraft",
      description:
        "Register an aircraft before it is talking (it registers itself when it is). `sysid` must match the MAVLink SYSID_THISMAV it broadcasts.",
      inputSchema: obj({
        name: { type: "string" },
        sysid: { type: "integer", minimum: 1, maximum: 255 },
        vehicle_class: { type: "string", enum: CLASSES },
      }, ["name", "sysid"]),
    },
    {
      name: "rename_aircraft",
      description: "Rename an aircraft, or set its vehicle class (multicopter, rover, fixed_wing). Self-registered ones are called \"Aircraft <sysid>\".",
      inputSchema: obj({
        unit: { type: "string", description: "Current name or id." },
        name: { type: "string", description: "Optional. The new name." },
        vehicle_class: { type: "string", enum: CLASSES },
      }, ["unit"]),
    },
    {
      name: "set_loadout",
      description:
        "Say what an aircraft carries — its loadout decides its roles: a camera, thermal camera or lidar makes it a surveyor (it can survey a zone). Replaces the whole list; [] for a bare airframe. A unit with edge AI will report its own; for a plain autopilot this is how the platform knows.",
      inputSchema: obj({
        unit: { type: "string", description: "Name or id." },
        loadout: { type: "array", items: { type: "string", enum: LOADOUT_ITEMS }, description: "What it carries." },
      }, ["unit", "loadout"]),
    },
    {
      name: "preflight",
      description:
        "Go/no-go for each aircraft before flying: live telemetry, GPS fix, EKF position, the autopilot's own pre-arm verdict, battery above the reserve, inside the geofence. Each failed check says why. Omit `units` for every registered aircraft.",
      inputSchema: obj({
        units: { type: "array", items: { type: "string" }, description: "Optional. Names or ids." },
      }),
    },
  ];
}

const SETUP = new Set(setupTools().map((t) => t.name));
export const isSetupTool = (name: string) => SETUP.has(name);

export async function callSetupTool(name: string, args: Json, agentId: string): Promise<Result> {
  const rt = await getRuntime();
  const db = getPool(rt.config.databaseUrl);
  const registry = await rt.units();
  const bySysid = new Map(registry.map((u) => [u.sysid, u]));
  const find = (v: unknown) => registry.find((u) => u.id === v || u.name.toLowerCase() === String(v).toLowerCase());
  const service = () => {
    const s = rt.links.status();
    return s != null && Date.now() - s.at < SERVICE_STALE_MS ? s : null;
  };
  const describe = (l: LinkStatus | undefined) => l && ({
    state: l.state,
    ...(l.error ? { error: l.error } : {}),
    aircraft: l.systems.map((s) => ({ sysid: s.sysid, name: bySysid.get(s.sysid)?.name ?? null, heard_ms_ago: s.lastHeartbeatMs })),
    bytes_in: l.rxBytes,
    ...(l.state === "open" && l.systems.length === 0 && (l.lastRxMs ?? Infinity) < 3_000
      ? { hint: "bytes are arriving but no autopilot heartbeat — the baud rate is probably wrong" } : {}),
  });
  const noService = {
    body: {
      error: "no_link_service",
      detail: "This scdrone relays aircraft through MAVProxy (the Docker stack), so connections are set up outside the app. The desktop app has a link service.",
    },
    isError: true,
  };

  if (name === "list_connections") {
    const s = service();
    const byUri = new Map((s?.links ?? []).map((l) => [l.uri, l]));
    const rows = await loadLinks(db).catch(() => []);
    return {
      body: {
        link_service: s != null,
        connections: rows.map((r) => ({ uri: r.uri, enabled: r.enabled, ...describe(byUri.get(r.uri)) })),
        serial_ports: rt.links.ports()?.ports ?? [],
        ...(s == null ? { note: noService.body.detail } : {}),
      },
    };
  }

  if (name === "connect") {
    const uri = String(args.uri ?? "").trim();
    try { parseUri(uri); } catch (err) { return { body: { error: "bad_uri", detail: err instanceof Error ? err.message : String(err) }, isError: true }; }
    if (!service()) return noService;
    await addLink(db, uri);
    await rt.links.publish();
    log(agentId, `connect ${uri}`);
    const wait = Math.min(Math.max(Number(args.wait_s) || 0, 0), MAX_WAIT_S);
    const end = Date.now() + wait * 1000;
    let l = service()?.links.find((x) => x.uri === uri);
    while (Date.now() < end && !(l?.state === "open" && l.systems.length > 0) && l?.state !== "error") {
      await new Promise((r) => setTimeout(r, 500));
      l = service()?.links.find((x) => x.uri === uri);
    }
    // Self-registration follows the first telemetry; give the names a moment to exist.
    if (l?.systems.length) await new Promise((r) => setTimeout(r, 1_500));
    const named = new Map((await rt.units()).map((u) => [u.sysid, u]));
    for (const [k, v] of named) bySysid.set(k, v);
    return { body: { uri, ...(describe(l) ?? { state: "opening" }) }, isError: l?.state === "error" };
  }

  if (name === "disconnect") {
    const uri = String(args.uri ?? "").trim();
    const row = (await loadLinks(db).catch(() => [])).find((r) => r.uri === uri);
    if (!row) return { body: { error: "unknown_connection", uri, detail: "list_connections shows what exists" }, isError: true };
    const flying = (service()?.links.find((l) => l.uri === uri)?.systems ?? [])
      .map((s) => ({ s, sample: rt.cache.get(s.sysid) }))
      .filter(({ sample }) => sample?.armed && (sample.altRelM ?? 0) > AIRBORNE_M)
      .map(({ s }) => bySysid.get(s.sysid)?.name ?? `sysid ${s.sysid}`);
    if (flying.length) {
      return {
        body: { error: "aircraft_airborne", flying, detail: "Disconnecting would cut their link and trip their failsafe. Land them first, or ask the operator." },
        isError: true,
      };
    }
    if (args.pause === true) await setLinkEnabled(db, row.id, false);
    else await deleteLink(db, row.id);
    await rt.links.publish();
    log(agentId, `${args.pause === true ? "pause" : "disconnect"} ${uri}`);
    return { body: { uri, done: args.pause === true ? "paused" : "removed" } };
  }

  if (name === "add_aircraft" || name === "rename_aircraft") {
    const vehicleClass = args.vehicle_class == null ? undefined : String(args.vehicle_class) as VehicleClass;
    if (vehicleClass && !CLASSES.includes(vehicleClass)) return { body: { error: "bad_vehicle_class", allowed: CLASSES }, isError: true };
    try {
      if (name === "add_aircraft") {
        const u = await insertUnit(db, { name: String(args.name ?? "").trim(), sysid: Number(args.sysid), vehicleClass: vehicleClass ?? "multicopter" });
        log(agentId, `add_aircraft ${u.name} sysid ${u.sysid}`);
        return { body: { id: u.id, name: u.name, sysid: u.sysid } };
      }
      const unit = find(args.unit);
      if (!unit) return { body: { error: "unknown_aircraft", unit: args.unit }, isError: true };
      const u = await updateUnit(db, unit.id, {
        ...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
        ...(vehicleClass ? { vehicleClass } : {}),
      });
      log(agentId, `rename_aircraft ${unit.name} → ${u?.name}`);
      return { body: { id: unit.id, name: u?.name, vehicle_class: u?.vehicleClass } };
    } catch (err) {
      if (err instanceof UnitConflict) return { body: { error: "conflict", field: err.field, detail: err.message }, isError: true };
      throw err;
    }
  }

  if (name === "set_loadout") {
    const unit = find(args.unit);
    if (!unit) return { body: { error: "unknown_aircraft", unit: args.unit }, isError: true };
    const items = Array.isArray(args.loadout) ? args.loadout.map(String) : null;
    const bad = items?.filter((i) => !isLoadoutItem(i)) ?? [];
    if (!items || bad.length) return { body: { error: "bad_loadout", unknown: bad, allowed: LOADOUT_ITEMS }, isError: true };
    const loadout = [...new Set(items)];
    await updateUnit(db, unit.id, { loadout });
    log(agentId, `set_loadout ${unit.name} → [${loadout.join(", ")}]`);
    return { body: { name: unit.name, loadout, roles: rolesOf(loadout) } };
  }

  if (name === "preflight") {
    const env = await rt.envelope();
    const wanted = Array.isArray(args.units) && args.units.length ? args.units.map(find) : registry;
    const now = Date.now();
    const unknown = Array.isArray(args.units) ? args.units.filter((_, i) => !wanted[i]) : [];
    const results = wanted.filter((u): u is NonNullable<typeof u> => u != null).map((u) => {
      const p = preflight(rt.cache.get(u.sysid), env, now);
      return { name: u.name, sysid: u.sysid, go: p.go, failed: p.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`), checks: p.checks };
    });
    return {
      body: {
        all_go: results.length > 0 && results.every((r) => r.go),
        aircraft: results,
        ...(unknown.length ? { unknown } : {}),
      },
    };
  }

  return { body: { error: "unknown_tool", tool: name }, isError: true };
}

/** Setup acts are not orders, so they are not audit rows; they are logged by who did them. */
function log(agentId: string, what: string) {
  console.log(`[mcp:setup] ${agentId}: ${what}`);
}

