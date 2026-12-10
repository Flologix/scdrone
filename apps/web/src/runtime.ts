// One MQTT connection and one telemetry cache per server process, created lazily.
//
// Next.js route handlers are request-scoped; the MQTT subscription is not. Holding it
// on a module singleton keeps a single subscription alive across requests instead of
// reconnecting on every call.
//
// The singleton hangs off globalThis rather than a module-level `let`, because a dev
// HMR reload hands the route a FRESH copy of this module. The old copy keeps its client
// alive, so two instances end up sharing one client id and take each other's session
// over every two seconds — telemetry arrives in bursts and every publish lands in a
// disconnected window. The client id carries a random suffix for the same reason at a
// larger scale: two web replicas must not collide either.

import {
  DEFAULT_STALE_MS, Fleet, LINK_TOPICS, TelemetryCache, buildWorldState, connect, createPublisher, desiredLinks, getPool,
  insertUnit, loadLinks, loadSiteEnvelope, loadUnits, loadZones, parseTelemetry, readConfig, updateUnit, upgradeSchema,
  type Config, type MqttLike, type Publisher, type UnitRecord,
} from "@scdrone/runtime";
import type { Envelope, VehicleClass, Zone } from "@scdrone/commands";

type Runtime = {
  config: Config;
  publisher: Publisher;
  cache: TelemetryCache;
  units: () => Promise<UnitRecord[]>;
  /** Named areas on the map, which tasks target (a survey flies one). */
  zones: () => Promise<Zone[]>;
  world: () => Promise<ReturnType<typeof buildWorldState>>;
  /**
   * The safety envelope as it stands right now.
   *
   * Read per-order rather than captured at startup, so moving the geofence or lowering
   * the ceiling takes effect on the next command instead of the next deploy. The env
   * values remain the fallback for a database with no site row.
   */
  envelope: () => Promise<Envelope>;
  /**
   * Every order goes through here: pilot gestures, approvals, MCP tool calls. It wraps
   * executeOrder() with tracking and continuous orders, and lives on this singleton
   * because both need the one telemetry stream this process already holds.
   */
  fleet: Fleet;
  /**
   * The link service's latest reports (packages/link). Null until one arrives — always,
   * in the Docker stack, which relays through MAVProxy and runs no link service.
   */
  links: {
    status: () => { at: number; links: LinkStatus[] } | null;
    ports: () => { at: number; ports: SerialPortInfo[] } | null;
    /** Republish the enabled links from the database, retained, for the link service. */
    publish: () => Promise<void>;
  };
};

export type LinkStatus = {
  uri: string;
  state: "opening" | "open" | "error" | "closed";
  error: string | null;
  rxBytes: number;
  txBytes: number;
  lastRxMs: number | null;
  systems: Array<{ sysid: number; type: number; lastHeartbeatMs: number }>;
};
export type SerialPortInfo = { path: string; manufacturer: string | null; product: string | null };

const KEY = Symbol.for("scdrone.runtime");
type Holder = { [KEY]?: Promise<Runtime> };
const holder = globalThis as unknown as Holder;

async function start(): Promise<Runtime> {
  const config = readConfig();
  const pool = getPool(config.databaseUrl);
  // A desktop install's database, or a Docker volume, can predate a column or table this
  // code reads (schema.ts). Bring it up to date before anything queries it.
  await upgradeSchema(pool).catch((err) => console.error("[runtime] schema upgrade failed:", err instanceof Error ? err.message : err));
  const cache = new TelemetryCache();

  const clientId = `scdrone-web-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const client: MqttLike = await connect(config.mqttUrl, clientId);
  // Position on `<prefix>/<sysid>`, discrete events (acks, autopilot text) one level down.
  client.subscribe(
    [
      `${config.telemetryPrefix}/+`, `${config.telemetryPrefix}/+/ack`, `${config.telemetryPrefix}/+/status`,
      LINK_TOPICS.status, LINK_TOPICS.ports,
    ],
    { qos: 1 },
    (err) => { if (err) console.error("[runtime] telemetry subscribe failed:", err.message); },
  );
  // Assigned below; messages can only arrive after connect() resolved, by which point it is.
  let fleet: Fleet | null = null;
  let linkStatus: { at: number; links: LinkStatus[] } | null = null;
  let linkPorts: { at: number; ports: SerialPortInfo[] } | null = null;
  client.on("message", ((topic: string, payload: Buffer) => {
    if (topic === LINK_TOPICS.status || topic === LINK_TOPICS.ports) {
      try {
        const body = JSON.parse(payload.toString());
        if (topic === LINK_TOPICS.status) linkStatus = body;
        else linkPorts = body;
      } catch { /* a malformed report is dropped; the next arrives within seconds */ }
      return;
    }
    const rest = topic.slice(config.telemetryPrefix.length + 1).split("/");
    const sysid = Number(rest[0]);
    if (!Number.isInteger(sysid)) return;
    if (rest.length === 1) {
      const sample = parseTelemetry(payload.toString(), Date.now());
      if (sample) {
        cache.put(sysid, sample);
        void register(sysid, sample.vehicleClass ?? null);
      }
      return;
    }
    let body: Record<string, unknown>;
    try { body = JSON.parse(payload.toString()); } catch { return; }
    if (rest[1] === "ack" && typeof body.command === "string" && typeof body.result === "string") {
      fleet?.onAck(sysid, { command: body.command, result: body.result });
    } else if (rest[1] === "status" && typeof body.text === "string") {
      fleet?.onStatusText(sysid, { severity: Number(body.severity ?? 6), text: body.text });
    }
  }) as never);

  const units = () => loadUnits(pool);

  // A vehicle that is talking to us but not in the registry registers itself, so a
  // desktop user plugs a radio in and sees it, rather than first having to know its sysid.
  // Its class comes from its own HEARTBEAT (MAV_TYPE): a plane registered as a copter
  // would be sent copter modes, so a class the vehicle reports overrides the registry's.
  // Once per sysid per process — and once more when its class first becomes known, since
  // a position can arrive before the heartbeat — so an operator who deletes a unit that is
  // still transmitting is not overruled every second.
  const autoRegister = process.env.SCDRONE_AUTO_REGISTER !== "0";
  const seen = new Map<number, VehicleClass | null>();
  async function register(sysid: number, cls: VehicleClass | null) {
    if (!autoRegister || (seen.has(sysid) && (seen.get(sysid) != null || cls == null))) return;
    seen.set(sysid, cls);
    try {
      const existing = (await units()).find((u) => u.sysid === sysid);
      if (existing) {
        if (cls && existing.vehicleClass !== cls) {
          await updateUnit(pool, existing.id, { vehicleClass: cls });
          console.log(`[runtime] ${existing.name} reports itself as ${cls}, not ${existing.vehicleClass} — updated`);
        }
        return;
      }
      const name = `${cls === "rover" ? "Rover" : "Aircraft"} ${sysid}`;
      const unit = await insertUnit(pool, { name, sysid, vehicleClass: cls ?? "multicopter" });
      console.log(`[runtime] registered sysid ${sysid} as "${unit.name}" (${unit.vehicleClass})`);
    } catch (err) {
      console.error(`[runtime] could not register sysid ${sysid}:`, err instanceof Error ? err.message : err);
    }
  }
  const publisher = createPublisher(client);
  const zones = () => loadZones(pool);
  const world = async () => {
    const [us, zs] = await Promise.all([units(), zones()]);
    return buildWorldState(us, cache, Date.now(), DEFAULT_STALE_MS, zs);
  };
  const envelope = () => loadSiteEnvelope(pool, config.envelope);

  const f = new Fleet({
    pool, publisher, commandPrefix: config.commandPrefix,
    world, units, envelope,
    sample: (sysid) => cache.get(sysid),
  });
  f.start();
  fleet = f;

  const publishLinks = async () => {
    const body = desiredLinks(await loadLinks(pool));
    await new Promise<void>((resolve, reject) => client.publish(
      LINK_TOPICS.desired, JSON.stringify(body), { qos: 1, retain: true },
      (err) => (err ? reject(err) : resolve()),
    ));
  };
  // A database made before the links table existed (an old Docker volume) has nothing to
  // publish; that is not a reason to fail the whole runtime.
  void publishLinks().catch((err) => console.warn("[runtime] links not published:", err.message));

  return {
    config, publisher, cache, units, zones, world, envelope, fleet: f,
    links: { status: () => linkStatus, ports: () => linkPorts, publish: publishLinks },
  };
}

/** Named `getRuntime`, not `runtime`: Next.js route segments reserve `runtime` as a
 *  config export, and a route importing this would shadow it. */
export function getRuntime(): Promise<Runtime> {
  holder[KEY] ??= start();
  return holder[KEY];
}
