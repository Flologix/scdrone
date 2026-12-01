#!/usr/bin/env node
// Battery watchdog — an agent's orbit drains through the reserve and the platform lands it.
// SITL only.
//
// An MCP agent takes off and orbits. The script then drains the aircraft's battery with
// MAV_CMD_BATTERY_RESET, which sets the remaining % and keeps the real capacity, so it
// goes on draining at a real rate. (Shrinking BATT_CAPACITY instead was tried: from a
// full battery it left ~90 mAh, which falls several % a second — straight through the
// reserve before step 1 could look.) It talks to SITL directly on its SERIAL1 TCP port
// (5762 + 10·instance), because the bridge has no such command and its command handlers
// are not to be touched. Checks:
//
//   1. above the reserve, nothing happens — the agent keeps its orbit
//   2. below the reserve, the orbit is superseded within seconds, with the reason
//   3. the landing is in the audit log as issued by the watchdog, not by a pilot
//   4. the aircraft actually lands
//   5. the agent cannot simply take off again — the order queues for an operator
//   6. parked directly over a grounded aircraft, it moves clear before landing (landing
//      in place would be refused for min_spacing — descending onto the other one)
//   7. and comes down at least the spacing floor away from it
//
// The battery is reset to where it started afterwards, whatever happens.
//
//   node scripts/battery-check.mjs                            # dev path: sitl-up.sh on this host
//   docker compose exec web node scripts/battery-check.mjs    # all-in-Docker (finds host "sitl")
//
// SCDRONE_SITL_HOST overrides where SITL is reached.

import { once } from "node:events";
import dns from "node:dns/promises";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import mavlink from "node-mavlink";

const { MavLinkPacketSplitter, MavLinkPacketParser, MavLinkProtocolV2, common, ardupilotmega, send } = mavlink;

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (p) => (await fetch(`${BASE}${p}`)).json();
const pilot = async (command) =>
  (await fetch(`${BASE}/api/command`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command }) })).json();

const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(28)} ${detail}`); };

const dist = (a, b) => {
  const r = 6_371_000, rad = Math.PI / 180;
  const x = (b.lng - a.lng) * rad * Math.cos(((a.lat + b.lat) / 2) * rad), y = (b.lat - a.lat) * rad;
  return Math.hypot(x, y) * r;
};

async function until(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(500); }
  return null;
}

/** A MAVLink link straight to one SITL instance, for the one command the bridge lacks. */
async function sitlLink(sysid) {
  const host = process.env.SCDRONE_SITL_HOST ?? (await dns.lookup("sitl").then(() => "sitl", () => "127.0.0.1"));
  const sock = net.connect(5762 + 10 * (sysid - 1), host);
  await once(sock, "connect");
  const protocol = new MavLinkProtocolV2(255, 190);
  const waiters = [];
  sock.pipe(new MavLinkPacketSplitter()).pipe(new MavLinkPacketParser()).on("data", (packet) => {
    if (packet.header.msgid !== common.CommandAck.MSG_ID) return;
    const ack = packet.protocol.data(packet.payload, common.CommandAck);
    for (const w of waiters.filter((x) => x.command === ack.command)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(ack.result); }
  });
  return {
    host,
    /** Set the remaining % of every battery. Resolves once the autopilot accepts it. */
    async setBattery(pct) {
      const command = ardupilotmega.MavCmd.BATTERY_RESET;
      const result = new Promise((resolve, reject) => {
        const w = { command, resolve };
        waiters.push(w);
        setTimeout(() => { if (waiters.includes(w)) { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`no COMMAND_ACK for BATTERY_RESET from ${host}`)); } }, 3000);
      });
      const m = new common.CommandLong();
      Object.assign(m, { targetSystem: sysid, targetComponent: 1, command, confirmation: 0,
        _param1: 0xffff, _param2: pct, _param3: 0, _param4: 0, _param5: 0, _param6: 0, _param7: 0 });
      await send(sock, m, protocol);
      const r = await result;
      if (r !== common.MavResult.ACCEPTED) throw new Error(`BATTERY_RESET → result ${r}`);
    },
    close: () => sock.destroy(),
  };
}

async function connect(name) {
  const client = new Client({ name, version: "1.0.0" });
  const headers = process.env.SCDRONE_MCP_TOKEN ? { Authorization: `Bearer ${process.env.SCDRONE_MCP_TOKEN}` } : {};
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/api/mcp`), { requestInit: { headers } }));
  return client;
}

async function call(client, name, args = {}) {
  const r = await client.callTool({ name, arguments: args });
  return { ...JSON.parse(r.content[0].text), isError: !!r.isError };
}

console.log("scdrone battery-watchdog check\n");
const agent = await connect("battery-check");
const reserve = (await call(agent, "get_fleet")).envelope.battery_reserve_pct;

// The fullest grounded aircraft that is ready to fly.
const candidates = (await getJson("/api/command")).units
  .filter((u) => u.position && !u.armed && u.prearm_ok && u.battery_pct != null && u.battery_pct > reserve + 8)
  .sort((a, b) => b.battery_pct - a.battery_pct);
const target = candidates[0];
if (!target) {
  console.error(`no grounded, armable aircraft above ${reserve + 8}% — ./scripts/sitl-restart.sh 3 gives fresh batteries`);
  process.exit(1);
}
const unit = async () => (await getJson("/api/command")).units.find((u) => u.id === target.id);

const link = await sitlLink(target.sysid);
const battery0 = target.battery_pct;
console.log(`  ${target.name} (sysid ${target.sysid}) at ${battery0}%, SITL at ${link.host}\n`);

/** Set the battery and wait for telemetry to report it. */
async function drainTo(pct) {
  await link.setBattery(pct);
  await until(async () => Math.abs((await unit()).battery_pct - pct) <= 1, 6_000);
  return (await unit()).battery_pct;
}

try {
  const up = await call(agent, "takeoff", { units: [target.name], alt: 15, wait_s: 60 });
  record("agent takes off", up.done && up.units[0].state === "arrived", up.units.map((u) => u.state).join(" "));

  // Centred 45 m north of the pad row (SITL parks aircraft 25 m apart east–west), so the
  // ring never passes over a parked aircraft. Over one, the watchdog's landing is refused
  // for min_spacing until the orbit carries it clear — real, but not what is tested here.
  const here = await unit();
  const orb = await call(agent, "orbit", { units: [target.name], lat: here.position.lat + 45 / 111_320, lng: here.position.lng, radius: 20, wait_s: 90 });
  record("agent orbits", orb.units?.[0]?.state === "active", orb.units?.map((u) => u.state).join(" ") ?? JSON.stringify(orb));

  const above = await drainTo(reserve + 5);
  await sleep(8_000);
  const still = await call(agent, "get_order", { order_id: orb.order_id });
  record("above reserve: left alone", above > reserve && still.units[0].state === "active",
    `at ${above}%, orbit ${still.units[0].state}`);

  const below = await drainTo(reserve - 6);
  const t0 = Date.now();
  const taken = await until(async () => {
    const s = await call(agent, "get_order", { order_id: orb.order_id });
    return s.units[0].state === "superseded" ? s.units[0] : null;
  }, 10_000);
  record("below reserve: orbit taken", !!taken && /battery_watchdog/.test(taken.detail ?? ""),
    taken ? `after ${((Date.now() - t0) / 1000).toFixed(1)} s at ${below}% — ${taken.detail}` : `still flying at ${below}%`);

  const { orders } = await getJson("/api/orders");
  const land = orders.find((o) => o.command.verb === "land" && o.command.units.includes(target.id) && new Date(o.issued_at).getTime() >= t0 - 2_000);
  record("audited as the watchdog", land?.issued_by?.kind === "watchdog" && land.dispatched,
    land ? `issued_by ${JSON.stringify(land.issued_by)}, dispatched ${land.dispatched}` : "no land order in the log");

  const down = await until(async () => { const u = await unit(); return u.alt_rel_m < 1 ? u : null; }, 120_000);
  record("aircraft lands", !!down, down ? `mode ${down.mode}, ${down.alt_rel_m} m` : `still at ${(await unit()).alt_rel_m} m`);

  await until(async () => !(await unit()).armed, 20_000);
  // Landing drains it further, often under the floor; the floor refuses outright, and the
  // point here is the reserve, which queues.
  await drainTo(reserve - 5);
  const again = await call(agent, "takeoff", { units: [target.name], alt: 15 });
  record("agent cannot relaunch", again.units?.[0]?.state === "queued", (again.queued_for_operator ?? []).join("; ") || JSON.stringify(again));
  // Leave no pending approval behind in the operator's queue.
  if (again.order_id) {
    await fetch(`${BASE}/api/approvals/${again.order_id}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "refuse" }) });
  }

  // ── Over a parked aircraft ──
  const parked = (await getJson("/api/command")).units
    .filter((u) => u.id !== target.id && u.position && !u.armed)
    .sort((a, b) => dist(a.position, here.position) - dist(b.position, here.position))[0];
  if (!parked) throw new Error("no parked aircraft to hover over");
  await link.setBattery(battery0);
  await until(async () => (await unit()).battery_pct >= battery0 - 1, 6_000);
  const up2 = await call(agent, "takeoff", { units: [target.name], alt: 15, wait_s: 60 });
  const over = await call(agent, "goto", { units: [target.name], lat: parked.position.lat, lng: parked.position.lng, wait_s: 90 });
  const hover = await unit();
  console.log(`  (hovering ${dist(hover.position, parked.position).toFixed(1)} m from ${parked.name}: takeoff ${up2.units[0].state}, goto ${over.units[0].state})`);

  const t1 = Date.now();
  await drainTo(reserve - 6);
  // The agent's goto has already arrived, so nothing is superseded; the audit log says it.
  const aside = await until(async () => (await getJson("/api/orders")).orders.find((o) =>
    o.command.verb === "goto" && o.issued_by.kind === "watchdog" && o.command.units.includes(target.id)
    && new Date(o.issued_at).getTime() >= t1 - 2_000), 10_000);
  record("over a parked one: moves clear", !!aside?.dispatched,
    aside ? `watchdog goto ${dist(aside.command.at, parked.position).toFixed(1)} m from ${parked.name}` : "no watchdog goto in the log");

  const down2 = await until(async () => { const u = await unit(); return u.alt_rel_m < 1 ? u : null; }, 120_000);
  const gap = down2 ? dist(down2.position, parked.position) : null;
  record("lands clear of it", gap != null && gap >= 5, gap != null ? `${gap.toFixed(1)} m from ${parked.name}` : `still at ${(await unit()).alt_rel_m} m`);
} catch (err) {
  record("error", false, err.stack ?? String(err));
} finally {
  await link.setBattery(battery0).catch((e) => console.error(`  ! battery not reset (${e.message}) — ./scripts/sitl-restart.sh gives fresh ones`));
  link.close();
  const u = await unit();
  if (u?.alt_rel_m > 1) await pilot({ verb: "land", units: [u.id] });
  await agent.close().catch(() => {});
}

const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? "✗" : "✓"} ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
