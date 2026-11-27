#!/usr/bin/env node
// Link loss — what the platform does when an aircraft goes quiet mid-order. SITL only.
//
// Cuts the relay (the "radio") while an aircraft is flying a goto, then checks:
//   1. the order marks the unit's telemetry stale within seconds
//   2. the world stops offering a position for it once telemetry is older than the stale
//      threshold, so a new order for it is refused as unplannable rather than planned
//      against where it used to be
//   3. when the link returns, telemetry resumes and the original order still completes
//
// The aircraft itself keeps flying its last setpoint while the link is down — that is
// ArduPilot's behaviour with the GCS failsafe off, as in SITL's defaults. A real aircraft
// should have FS_GCS_ENABLE set, so it returns or lands when the ground station is lost.
//
//   node scripts/link-loss-check.mjs        # needs sitl-up.sh running, aircraft on the ground

import { execSync, spawnSync } from "node:child_process";

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (p) => (await fetch(`${BASE}${p}`)).json();
const post = async (command) =>
  (await fetch(`${BASE}/api/command`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command }) })).json();

const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(26)} ${detail}`); };

async function until(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(500); }
  return null;
}

console.log("scdrone link-loss check\n");
const units = (await getJson("/api/command")).units.filter((u) => u.position);
const u = units[0];
if (!u) { console.error("no aircraft reporting"); process.exit(1); }

const up = await post({ verb: "takeoff", units: [u.id], alt: 15 });
await until(async () => (await getJson(`/api/orders/${up.order_id}`)).done, 60_000);

const go = await post({ verb: "move", units: [u.id], bearingDeg: 90, distanceM: 150 });
await sleep(3000);

// Cut the radio.
spawnSync("pkill", ["-f", "[m]avproxy.py --master=udpin"]);
const cutAt = Date.now();

const stale = await until(async () => (await getJson(`/api/orders/${go.order_id}`)).units[0].stale, 10_000);
record("order marks unit stale", !!stale, stale ? `after ${((Date.now() - cutAt) / 1000).toFixed(1)} s` : "never");

await until(async () => (await getJson("/api/command")).units.find((x) => x.id === u.id).position == null, 20_000);
const blind = await post({ verb: "move", units: [u.id], bearingDeg: 0, distanceM: 20 });
record("blind order refused", blind.verdict === "violate" && /no_position/.test(JSON.stringify(blind.violations)),
  (blind.violations ?? []).map((v) => v.message).join("; ") || blind.verdict);

// Restore the radio. sitl-up.sh only starts what is missing — here, the relay.
const count = units.length;
execSync(`./scripts/sitl-up.sh ${count}`, { cwd: new URL("..", import.meta.url).pathname, stdio: "ignore", env: process.env, timeout: 120_000 });
const back = await until(async () => {
  const x = (await getJson("/api/command")).units.find((y) => y.id === u.id);
  return x.position && x.telemetry_age_ms < 2000 ? x : null;
}, 60_000);
record("telemetry resumes", !!back, back ? `${((Date.now() - cutAt) / 1000).toFixed(0)} s after the cut` : "never");

// The order the link was cut during: superseded by nothing, so it should still arrive.
const done = await until(async () => {
  const s = await getJson(`/api/orders/${go.order_id}`);
  return s.done ? s : null;
}, 90_000);
record("original order completes", done?.units[0].state === "arrived", done ? done.units[0].state : "not done");

const land = await post({ verb: "land", units: [u.id] });
const landed = await until(async () => (await getJson(`/api/orders/${land.order_id}`)).done, 120_000);
record("lands", !!landed, landed ? "on the ground" : "timed out");

const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? "✗" : "✓"} ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
