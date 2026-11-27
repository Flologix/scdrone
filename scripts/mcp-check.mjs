#!/usr/bin/env node
// MCP acceptance — an agent flies the fleet through /api/mcp, the way Claude Code would.
//
// Not zero-dependency like the other scripts: it uses the MCP SDK's own client, because
// the point is to prove a real MCP client works, not a hand-rolled imitation of one.
//
// Requires the stack (dev-up.sh) and SITL (sitl-up.sh N, N ≥ 2) to be running, with every
// aircraft on the ground.
//
//   node scripts/mcp-check.mjs

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok });
  console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(22)} ${detail}`);
}

async function connect(name) {
  const client = new Client({ name, version: "1.0.0" });
  const headers = process.env.SCDRONE_MCP_TOKEN ? { Authorization: `Bearer ${process.env.SCDRONE_MCP_TOKEN}` } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers } }));
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  const body = JSON.parse(r.content[0].text);
  return { ...body, isError: !!r.isError };
}

const states = (o) => (o.units ?? []).map((u) => `${u.name}:${u.state}`).join(" ");

console.log("scdrone MCP check\n");
const agent = await connect("mcp-check");
const rival = await connect("rival-agent");

try {
  const { tools } = await agent.listTools();
  const names = tools.map((t) => t.name);
  const expected = ["get_fleet", "get_order", "goto", "move", "form_up", "takeoff", "land", "halt", "orbit", "follow", "look_at"];
  record("tools listed", expected.every((n) => names.includes(n)), names.join(", "));

  // A freshly booted aircraft refuses to arm until its EKF has a position. That refusal
  // is correct (and reported), but it is not what this check is testing.
  // ArduPilot raises its pre-arm bit ~10 s before it will actually arm, so the readiness
  // has to have held for 15 s.
  for (let held = 0, i = 0; held < 15_000 && i < 120; i++) {
    const f = await call(agent, "get_fleet");
    const ready = f.units.length >= 2 && f.units.every((u) => u.ekf_ok === true && u.ready_to_arm === true);
    held = ready ? held + 1000 : 0;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const fleet = await call(agent, "get_fleet");
  const units = fleet.units.map((u) => u.name);
  record("get_fleet", units.length >= 2 && fleet.you_are === "mcp:mcp-check",
    `${units.length} aircraft (${units.join(", ")}), you are ${fleet.you_are}, ceiling ${fleet.envelope.alt_ceiling_m} m`);
  const group = units.slice(0, Math.min(3, units.length));

  const bad = await call(agent, "takeoff", { units: group, alt: 500 });
  record("envelope refuses", bad.isError && bad.verdict === "violate", (bad.refused_because ?? []).join("; ").slice(0, 90));

  const typo = await call(agent, "orbit", { units: group, lat: 0, lng: 0 });
  record("bad args explained", typo.isError && /radius/.test(typo.detail ?? ""), typo.detail ?? "");

  const up = await call(agent, "takeoff", { units: group, alt: 15, wait_s: 60 });
  record("takeoff, waited", up.done && up.units.every((u) => u.state === "arrived"), states(up));

  const mv = await call(agent, "move", { units: group, bearing_deg: 45, distance_m: 60, wait_s: 90 });
  record("move, waited", mv.done && mv.units.every((u) => u.state === "arrived"), states(mv));

  const c = (await call(agent, "get_fleet")).units.filter((u) => group.includes(u.name));
  const centre = { lat: c.reduce((s, u) => s + u.lat, 0) / c.length, lng: c.reduce((s, u) => s + u.lng, 0) / c.length };
  const orb = await call(agent, "orbit", { units: group, lat: centre.lat, lng: centre.lng, radius: 35, wait_s: 60 });
  record("orbit established", orb.done && orb.units.every((u) => u.state === "active"), states(orb));

  const steal = await call(rival, "halt", { units: [group[0]] });
  record("rival agent blocked", steal.isError && steal.error === "units_held", (steal.detail ?? []).join("; "));

  const held = await call(agent, "get_fleet");
  record("ownership visible", held.units.filter((u) => group.includes(u.name)).every((u) => u.controlled_by === "mcp:mcp-check"),
    held.units.map((u) => `${u.name}→${u.controlled_by}`).join(" "));

  // The operator takes one unit back through the ordinary pilot path.
  const pilotTarget = held.units.find((u) => u.name === group[0]);
  await fetch(`${BASE}/api/command`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command: { verb: "halt", units: [pilotTarget.id] } }),
  });
  const after = await call(agent, "get_order", { order_id: orb.order_id });
  const u0 = after.units.find((u) => u.name === group[0]);
  record("pilot takes it back", u0.state === "superseded", states(after));

  if (group.length >= 2) {
    const fol = await call(agent, "follow", { units: group.slice(2), target: group[1], wait_s: 5 });
    record("follow accepted", !fol.isError || group.length < 3, states(fol) || "(no followers with 2 aircraft)");
  }

  const down = await call(agent, "land", { units: group, wait_s: 90 });
  record("land, waited", down.done && down.units.every((u) => u.state === "arrived"), states(down));
} catch (err) {
  record("error", false, err.stack ?? String(err));
} finally {
  // Whatever happened above, nothing is left in the air. A pilot order, so it supersedes
  // any agent's hold on the units.
  const ids = (await fetch(`${BASE}/api/command`).then((r) => r.json())).units.filter((u) => u.position && u.alt_rel_m > 1).map((u) => u.id);
  if (ids.length) {
    await fetch(`${BASE}/api/command`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command: { verb: "land", units: ids } }) });
  }
  await agent.close().catch(() => {});
  await rival.close().catch(() => {});
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? "✗" : "✓"} ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
