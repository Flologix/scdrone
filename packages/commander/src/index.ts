// The commander process.
//
// It exists as a separate process because agent lifetime must not depend on a browser
// session — closing a tab cannot be allowed to strand delegated units mid-flight.
//
// This file is wiring only: config, MQTT, telemetry cache, world snapshot, control port.
// Agents arrive in a later task.

import {
  TelemetryCache, buildWorldState, connect, createPublisher, getPool, loadUnits, parseTelemetry,
} from "@scdrone/runtime";
import { readCommanderConfig } from "./config.js";
import { createServer, type Routes } from "./server.js";

async function main(): Promise<void> {
  const config = readCommanderConfig();
  const pool = getPool(config.runtime.databaseUrl);
  const cache = new TelemetryCache();

  const client = await connect(config.runtime.mqttUrl, `scdrone-commander-${process.pid}`);
  client.subscribe(`${config.runtime.telemetryPrefix}/+`, { qos: 0 }, (err) => {
    if (err) console.error("[commander] telemetry subscribe failed:", err.message);
  });
  client.on("message", ((topic: string, payload: Buffer) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(payload.toString(), Date.now());
    if (sample) cache.put(sysid, sample);
  }) as never);

  const publisher = createPublisher(client);
  const units = () => loadUnits(pool);
  const world = async () => buildWorldState(await units(), cache, Date.now());

  const routes: Routes = {
    "GET /health": async () => {
      const w = await world();
      return {
        status: 200,
        body: {
          ok: true,
          mqtt: publisher.isConnected(),
          units: w.units.length,
          reporting: w.units.filter((u) => u.position != null).length,
        },
      };
    },
  };

  const server = await createServer({ port: config.port, token: config.token, routes });
  console.log(`[commander] control port http://127.0.0.1:${server.port}`);
  console.log(`[commander] mqtt ${config.runtime.mqttUrl} · llm ${config.llm.baseUrl} (${config.llm.model})`);

  const shutdown = async () => {
    console.log("[commander] shutting down");
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((err) => {
  console.error("[commander] failed to start:", err);
  process.exit(1);
});
