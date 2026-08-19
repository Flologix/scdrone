// One MQTT connection and one telemetry cache per server process, created lazily.
//
// Next.js route handlers are request-scoped; the MQTT subscription is not. Holding it
// on a module singleton keeps a single subscription alive across requests instead of
// reconnecting on every call.

import {
  TelemetryCache, buildWorldState, connect, createPublisher, getPool, loadUnits,
  parseTelemetry, readConfig,
  type Config, type MqttLike, type Publisher, type UnitRecord,
} from "@scdrone/runtime";

type Runtime = {
  config: Config;
  publisher: Publisher;
  cache: TelemetryCache;
  units: () => Promise<UnitRecord[]>;
  world: () => Promise<ReturnType<typeof buildWorldState>>;
};

let started: Promise<Runtime> | null = null;

async function start(): Promise<Runtime> {
  const config = readConfig();
  const pool = getPool(config.databaseUrl);
  const cache = new TelemetryCache();

  const client: MqttLike = await connect(config.mqttUrl, `scdrone-web-${process.pid}`);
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
  };
}

/** Named `getRuntime`, not `runtime`: Next.js route segments reserve `runtime` as a
 *  config export, and a route importing this would shadow it. */
export function getRuntime(): Promise<Runtime> {
  if (!started) started = start();
  return started;
}
