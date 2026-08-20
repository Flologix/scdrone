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
  TelemetryCache, buildWorldState, connect, createPublisher, getPool, loadSiteEnvelope,
  loadUnits, parseTelemetry, readConfig,
  type Config, type MqttLike, type Publisher, type UnitRecord,
} from "@scdrone/runtime";
import type { Envelope } from "@scdrone/commands";

type Runtime = {
  config: Config;
  publisher: Publisher;
  cache: TelemetryCache;
  units: () => Promise<UnitRecord[]>;
  world: () => Promise<ReturnType<typeof buildWorldState>>;
  /**
   * The safety envelope as it stands right now.
   *
   * Read per-order rather than captured at startup, so moving the geofence or lowering
   * the ceiling takes effect on the next command instead of the next deploy. The env
   * values remain the fallback for a database with no site row.
   */
  envelope: () => Promise<Envelope>;
};

const KEY = Symbol.for("scdrone.runtime");
type Holder = { [KEY]?: Promise<Runtime> };
const holder = globalThis as unknown as Holder;

async function start(): Promise<Runtime> {
  const config = readConfig();
  const pool = getPool(config.databaseUrl);
  const cache = new TelemetryCache();

  const clientId = `scdrone-web-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const client: MqttLike = await connect(config.mqttUrl, clientId);
  client.subscribe(`${config.telemetryPrefix}/+`, { qos: 0 }, (err) => {
    if (err) console.error("[runtime] telemetry subscribe failed:", err.message);
  });
  client.on("message", ((topic: string, payload: Buffer) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(payload.toString(), Date.now());
    if (sample) cache.put(sysid, sample);
  }) as never);

  const units = () => loadUnits(pool);

  return {
    config,
    publisher: createPublisher(client),
    cache,
    units,
    world: async () => buildWorldState(await units(), cache, Date.now()),
    envelope: () => loadSiteEnvelope(pool, config.envelope),
  };
}

/** Named `getRuntime`, not `runtime`: Next.js route segments reserve `runtime` as a
 *  config export, and a route importing this would shadow it. */
export function getRuntime(): Promise<Runtime> {
  holder[KEY] ??= start();
  return holder[KEY];
}
