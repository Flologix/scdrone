#!/usr/bin/env node
// Setup acceptance — an MCP agent connects aircraft and gets them ready, nobody typing a
// port name. Needs the desktop stack (link service) and SITL with no links yet:
//
//   npm start -w @scdrone/desktop                     # or the desktop app
//   SITL_HOST=172.18.0.2 node scripts/setup-check.mjs  # the sitl container's IP
//
// Checks:
//   1. list_connections reports the link service
//   2. connect with wait_s: open, and the aircraft answered (self-registered by name)
//   3. a bad connection string is refused with the reason
//   4. rename_aircraft, and the new name is what get_fleet shows
//   5. preflight: a verdict per aircraft, every check named
//   6. disconnect is refused while that aircraft is airborne — then allowed once landed

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const HOST = process.env.SITL_HOST ?? "127.0.0.1";
const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(30)} ${detail}`); };

const client = new Client({ name: "setup-check", version: "1.0.0" });
const headers = process.env.SCDRONE_MCP_TOKEN ? { Authorization: `Bearer ${process.env.SCDRONE_MCP_TOKEN}` } : {};
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers } }));
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...JSON.parse(r.content[0].text), isError: !!r.isError };
};

console.log("scdrone setup check\n");
const uris = [5762, 5772, 5782].map((p) => `tcp:${HOST}:${p}`);
let flownName = null;
try {
  const { tools } = await client.listTools();
  const want = ["list_connections", "connect", "disconnect", "add_aircraft", "rename_aircraft", "preflight"];
  record("setup tools listed", want.every((n) => tools.some((t) => t.name === n)), want.filter((n) => !tools.some((t) => t.name === n)).join(", ") || "all six");

  const before = await call("list_connections");
  record("link service present", before.link_service === true, `${before.connections.length} connections, ${before.serial_ports.length} serial ports`);

  const bad = await call("connect", { uri: "http://nope" });
  record("bad uri refused", bad.isError && bad.error === "bad_uri", bad.detail ?? JSON.stringify(bad));

  const connected = [];
  for (const uri of uris) connected.push(await call("connect", { uri, wait_s: 20 }));
  const names = connected.flatMap((c) => (c.aircraft ?? []).map((a) => a.name));
  record("connect, waited", connected.every((c) => c.state === "open" && c.aircraft?.length === 1 && c.aircraft[0].name),
    connected.map((c) => `${c.uri.split(":").pop()}→${c.aircraft?.map((a) => `${a.name ?? "?"}(sys ${a.sysid})`).join(",") || c.state}`).join(" "));

  const first = names[0];
  const renamed = await call("rename_aircraft", { unit: first, name: "Falcon-1" });
  const fleet = await call("get_fleet");
  record("rename", renamed.name === "Falcon-1" && fleet.units.some((u) => u.name === "Falcon-1"), `${first} → ${renamed.name}`);

  // Preflight right after connecting can fairly be a no-go (a cold SITL's EKF); the claim
  // checked is that it answers per aircraft, every check named.
  let pf = await call("preflight");
  for (let i = 0; i < 30 && !pf.all_go; i++) { await new Promise((r) => setTimeout(r, 2000)); pf = await call("preflight"); }
  record("preflight", pf.aircraft.length === 3 && pf.aircraft.every((a) => a.checks.length === 6),
    pf.aircraft.map((a) => `${a.name}:${a.go ? "GO" : "NO-GO (" + a.failed.join("; ") + ")"}`).join(" "));

  flownName = "Falcon-1";
  const up = await call("takeoff", { units: [flownName], alt: 10, wait_s: 45 });
  const airborneUri = connected.find((c) => c.aircraft?.some((a) => a.name === first))?.uri;
  const refused = await call("disconnect", { uri: airborneUri });
  record("disconnect refused airborne", up.units?.[0]?.state === "arrived" && refused.isError && refused.error === "aircraft_airborne",
    `takeoff ${up.units?.[0]?.state}; ${refused.detail ?? JSON.stringify(refused)}`);

  const down = await call("land", { units: [flownName], wait_s: 45 });
  await new Promise((r) => setTimeout(r, 3000));
  const allowed = await call("disconnect", { uri: airborneUri, pause: true });
  record("disconnect once landed", down.units?.[0]?.state === "arrived" && allowed.done === "paused", `land ${down.units?.[0]?.state}; ${allowed.done ?? allowed.error}`);
  await call("connect", { uri: airborneUri });
} catch (err) {
  record("error", false, err.stack ?? String(err));
} finally {
  if (flownName) await call("land", { units: [flownName] }).catch(() => {});
  await client.close().catch(() => {});
}

const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? "✗" : "✓"} ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
