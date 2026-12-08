// scdrone with nothing installed but Node: the whole stack in one command.
//
//   node apps/desktop/src/local.js        (or: npm start -w @scdrone/desktop)
//
// What the Docker stack runs as five services, this runs as one process and two children:
//
//   this process   MQTT broker (Aedes, TCP + WebSocket) and the link service
//   child          the bridge, unchanged (packages/bridge/src/bridge.js)
//   child          the web app (`next start`), on PGlite instead of Postgres
//
// The bridge and web stay separate processes because that is how they have always run —
// the bridge's timings were tuned in its own event loop, and Next owns its server. The
// Electron app (main.js) calls start() from this file; nothing here knows about Electron.
//
// Ports are the Docker stack's, so the map, scripts and MCP clients work unchanged:
// web 3210, MQTT 1884, MQTT-WS 9002. Do not run both at once.

import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Aedes } from "aedes";
import { WebSocketServer, createWebSocketStream } from "ws";
import { startLinkService } from "@scdrone/link";

const ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** Where the database and settings live, per platform convention. */
export function defaultDataDir() {
  if (process.env.SCDRONE_DATA_DIR) return process.env.SCDRONE_DATA_DIR;
  const home = os.homedir();
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), "scdrone");
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "scdrone");
  return path.join(process.env.XDG_DATA_HOME ?? path.join(home, ".local", "share"), "scdrone");
}

/**
 * @param {{
 *   root?: string, dataDir?: string,
 *   bind?: string,                  // 127.0.0.1 unless told otherwise: /api/mcp flies aircraft
 *   ports?: { web?: number, mqtt?: number, mqttWs?: number, bridgeUdp?: number },
 *   node?: { command: string, env?: Record<string, string> },  // how to run a child Node
 *   log?: (line: string) => void,
 * }} [opts]
 */
export async function start(opts = {}) {
  const root = opts.root ?? ROOT;
  const dataDir = opts.dataDir ?? defaultDataDir();
  const bind = opts.bind ?? process.env.SCDRONE_BIND ?? "127.0.0.1";
  const ports = { web: 3210, mqtt: 1884, mqttWs: 9002, bridgeUdp: 14560, ...opts.ports };
  const node = opts.node ?? { command: process.execPath };
  const log = opts.log ?? ((l) => console.log(l));

  // Before anything is created: a refused start leaves nothing behind.
  for (const [name, port] of [["web", ports.web], ["MQTT", ports.mqtt], ["MQTT WebSocket", ports.mqttWs]]) {
    if (await inUse(port, bind)) throw new Error(`port ${port} (${name}) is already in use — is the Docker stack running? (docker compose down)`);
  }
  mkdirSync(dataDir, { recursive: true });

  // ── MQTT broker ──
  const broker = await Aedes.createBroker();
  const tcp = net.createServer(broker.handle);
  await new Promise((r) => tcp.listen(ports.mqtt, bind, r));
  const wsHttp = http.createServer();
  new WebSocketServer({ server: wsHttp }).on("connection", (sock, req) => broker.handle(createWebSocketStream(sock), req));
  await new Promise((r) => wsHttp.listen(ports.mqttWs, bind, r));
  const mqttUrl = `mqtt://127.0.0.1:${ports.mqtt}`;
  log(`[local] MQTT on ${bind}:${ports.mqtt}, WebSocket ${bind}:${ports.mqttWs}`);

  // ── link service ──
  const links = await startLinkService({
    mqttUrl, bridge: { host: "127.0.0.1", port: ports.bridgeUdp }, log: (m) => log(`[link] ${m}`),
  });

  // ── bridge and web ──
  const children = [];
  const child = (name, args, cwd, env) => {
    const p = spawn(node.command, args, { cwd, env: { ...process.env, ...node.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const prefix = (buf) => { for (const line of buf.toString().split("\n")) if (line.trim()) log(`[${name}] ${line}`); };
    p.stdout.on("data", prefix);
    p.stderr.on("data", prefix);
    p.on("exit", (code, sig) => { if (!stopping) log(`[local] ${name} exited (${sig ?? code})`); });
    children.push(p);
    return p;
  };

  child("bridge", [path.join(root, "packages/bridge/src/bridge.js")], root, {
    MQTT_URL: mqttUrl,
    MAVLINK_UDP_HOST: "127.0.0.1",
    MAVLINK_UDP_PORT: String(ports.bridgeUdp),
    // Its database writes belong to the predecessor project's schema.
    MAVLINK_BRIDGE_DB_WRITES: "0",
  });

  const webDir = path.join(root, "apps/web");
  child("web", [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(ports.web), "-H", bind], webDir, {
    DATABASE_URL: `pglite://${path.join(dataDir, "db")}`,
    SCDRONE_SCHEMA_SQL: path.join(root, "db/init.sql"),
    MQTT_URL: mqttUrl,
    // Fallbacks only: the site_config row is what the envelope is read from.
    SCDRONE_HOME_LAT: process.env.SCDRONE_HOME_LAT ?? "-35.363262",
    SCDRONE_HOME_LNG: process.env.SCDRONE_HOME_LNG ?? "149.165237",
    NODE_ENV: "production",
  });

  const url = `http://${bind === "0.0.0.0" ? "127.0.0.1" : bind}:${ports.web}`;
  const ready = waitForHttp(`${url}/api/command`, 90_000);

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    for (const p of children) p.kill("SIGTERM");
    await links.close().catch(() => {});
    await new Promise((r) => broker.close(r));
    tcp.close();
    wsHttp.close();
  }

  return { url, ready, stop, dataDir };
}

function inUse(port, host) {
  return new Promise((resolve) => {
    const s = net.createServer().once("error", () => resolve(true)).once("listening", () => s.close(() => resolve(false)));
    s.listen(port, host);
  });
}

async function waitForHttp(url, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { if ((await fetch(url)).ok) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up within ${ms / 1000} s`);
}

// Run directly: start, say where, stop cleanly on Ctrl-C.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await start().catch((err) => { console.error(`[local] ${err.message}`); process.exit(1); });
  console.log(`[local] data in ${app.dataDir}`);
  app.ready.then(() => console.log(`\n  scdrone is up: ${app.url}\n`), (err) => console.error(`[local] ${err.message}`));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => app.stop().then(() => process.exit(0)));
}
