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
import { mkdirSync, readFileSync } from "node:fs";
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
 * Where the pieces are. Two layouts: this repository, and the packaged app that
 * apps/desktop/scripts/stage.mjs assembles (a standalone Next server, no workspace).
 * `web` builds the child's argv for a port and bind address.
 */
export function repoPaths(root = ROOT) {
  return {
    bridge: path.join(root, "packages/bridge/src/bridge.js"),
    schemaSql: path.join(root, "db/init.sql"),
    web: (port, bind) => ({
      args: [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(port), "-H", bind],
      cwd: path.join(root, "apps/web"),
      env: {},
    }),
  };
}

/** `webRoot`: the standalone server — inside `root` when staged, in resources/ when packed. */
export function stagedPaths(root, webRoot = path.join(root, "web")) {
  return {
    bridge: path.join(root, "bridge/src/bridge.js"),
    schemaSql: path.join(root, "db/init.sql"),
    web: (port, bind) => ({
      args: [path.join(webRoot, "apps/web/server.js")],
      cwd: path.join(webRoot, "apps/web"),
      env: { PORT: String(port), HOSTNAME: bind },
    }),
  };
}

/**
 * @param {{
 *   paths?: ReturnType<typeof repoPaths>, dataDir?: string,
 *   bind?: string,                  // 127.0.0.1 unless told otherwise: /api/mcp flies aircraft
 *   ports?: { web?: number, mqtt?: number, mqttWs?: number, bridgeUdp?: number },
 *   node?: { command: string, env?: Record<string, string> },  // how to run a child Node
 *   log?: (line: string) => void,
 * }} [opts]
 */
export async function start(opts = {}) {
  const paths = opts.paths ?? repoPaths();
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
    // Its own process group (Unix), so stopping it stops what it started: Next's launcher
    // forks a worker, and killing only the launcher left the worker running.
    const p = spawn(node.command, args, {
      cwd, env: { ...process.env, ...node.env, ...env }, stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const prefix = (buf) => { for (const line of buf.toString().split("\n")) if (line.trim()) log(`[${name}] ${line}`); };
    p.stdout.on("data", prefix);
    p.stderr.on("data", prefix);
    p.on("exit", (code, sig) => { if (!stopping) log(`[local] ${name} exited (${sig ?? code})`); });
    children.push(p);
    return p;
  };

  child("bridge", [paths.bridge], path.dirname(paths.bridge), {
    MQTT_URL: mqttUrl,
    MAVLINK_UDP_HOST: "127.0.0.1",
    MAVLINK_UDP_PORT: String(ports.bridgeUdp),
    // Its database writes belong to the predecessor project's schema.
    MAVLINK_BRIDGE_DB_WRITES: "0",
  });

  const web = paths.web(ports.web, bind);
  child("web", web.args, web.cwd, {
    ...web.env,
    DATABASE_URL: `pglite://${path.join(dataDir, "db")}`,
    SCDRONE_SCHEMA_SQL: paths.schemaSql,
    MQTT_URL: mqttUrl,
    // Shown in the app's menu. ../package.json is the desktop package in the repository
    // and the app's own package.json when packaged — local.js sits one level down in both.
    SCDRONE_APP_VERSION: appVersion(),
    // Fallbacks only: the site_config row is what the envelope is read from.
    SCDRONE_HOME_LAT: process.env.SCDRONE_HOME_LAT ?? "-35.363262",
    SCDRONE_HOME_LNG: process.env.SCDRONE_HOME_LNG ?? "149.165237",
    NODE_ENV: "production",
  });

  const url = `http://${bind === "0.0.0.0" ? "127.0.0.1" : bind}:${ports.web}`;
  const ready = waitForHttp(`${url}/api/command`, 90_000);

  let stopping = false;
  /** @type {Promise<void> | null} */
  let stopped = null;
  // Every caller gets the same promise. stdin raises both "end" and "close"; a second
  // call that returned at once let its caller exit while the children were still running.
  function stop() {
    stopping = true;
    stopped ??= (async () => {
      await Promise.all(children.map(stopTree));
      await links.close().catch(() => {});
      await new Promise((r) => broker.close(r));
      tcp.close();
      wsHttp.close();
    })();
    return stopped;
  }

  return { url, ready, stop, dataDir };
}

/** Stop a child and everything it started; SIGKILL whatever is still there after 3 s. */
function stopTree(p) {
  if (p.exitCode != null || p.signalCode != null) return Promise.resolve();
  const gone = new Promise((r) => p.once("exit", r));
  const signal = (sig) => {
    try {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(p.pid), "/T", ...(sig === "SIGKILL" ? ["/F"] : [])]);
      else process.kill(-p.pid, sig);
    } catch { /* already gone */ }
  };
  signal("SIGTERM");
  const force = setTimeout(() => signal("SIGKILL"), 3_000);
  return gone.finally(() => { clearTimeout(force); signal("SIGKILL"); });
}

/**
 * The compact banner (docs/art/banner-compact.*): colour on a truecolor terminal, plain on
 * another, nothing when nobody is watching — the desktop app reads this output, it does
 * not show it.
 */
function banner(env) {
  if (env.SCDRONE_WATCH_STDIN === "1" || !process.stdout.isTTY) return "";
  const ext = /^(truecolor|24bit)$/.test(env.COLORTERM ?? "") ? "ans" : "txt";
  for (const dir of [".", "../../../docs/art"]) {
    try { return readFileSync(fileURLToPath(new URL(`${dir}/banner-compact.${ext}`, import.meta.url)), "utf8") + "\n"; } catch { /* next */ }
  }
  return "";
}

function appVersion() {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")).version ?? "";
  } catch {
    return "";
  }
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
//
// The desktop app runs this as its own process (main.js) so the flight stack never shares
// an event loop with the window, and tells it where things are through the environment:
//   SCDRONE_APP_ROOT, SCDRONE_WEB_ROOT   the packaged layout (else: this repository)
//   SCDRONE_WATCH_STDIN=1                exit when stdin closes — i.e. when the app that
//                                        started us is gone, however it went. Signals do not
//                                        reach a child on Windows; a closed pipe does.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const paths = env.SCDRONE_APP_ROOT ? stagedPaths(env.SCDRONE_APP_ROOT, env.SCDRONE_WEB_ROOT) : repoPaths();
  const node = env.SCDRONE_CHILD_ELECTRON === "1" ? { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } } : undefined;
  const app = await start({ paths, node }).catch((err) => { console.error(`[local] ${err.message}`); process.exit(1); });
  console.log(`[local] data in ${app.dataDir}`);
  // main.js waits for the words "scdrone is up" on this output: keep them.
  app.ready.then(() => console.log(`\n${banner(env)}  scdrone is up: ${app.url}\n`), (err) => { console.error(`[local] ${err.message}`); process.exit(1); });
  const quit = () => app.stop().then(() => process.exit(0));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, quit);
  if (env.SCDRONE_WATCH_STDIN === "1") {
    // The parent is gone, so is the reader of our output: the next log line raises EPIPE,
    // and unhandled, that crashed this process halfway through stopping its children.
    for (const out of [process.stdout, process.stderr]) out.on("error", () => {});
    process.stdin.on("close", quit);
    process.stdin.on("end", quit);
    process.stdin.resume();
  }
}
