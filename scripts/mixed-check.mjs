#!/usr/bin/env node
// Mixed fleet — a copter, a plane and a rover, each told only what it can do, in its own
// modes. SITL only.
//
//   SITL_PLANES=1 SITL_ROVERS=1 docker compose up -d --build --wait
//   docker compose exec web node scripts/mixed-check.mjs
//
// Checks:
//   1. the plane and the rover register as what they are (from their HEARTBEAT)
//   2. their flight modes are named from their own tables, not the copter's
//   3. what a vehicle cannot do is refused, with the reason (rover takeoff, plane look_at,
//      a plane orbit too tight to fly)
//   4. rover: drives somewhere and stops in HOLD — never the copter's BRAKE
//   5. plane: takes off, and halt puts it in LOITER (circling), land in RTL
//   6. the copter's halt is still BRAKE
//
// Zero dependencies.

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (p) => (await fetch(`${BASE}${p}`)).json();
const post = async (command) =>
  (await fetch(`${BASE}/api/command`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command }) })).json();

const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(30)} ${detail}`); };

async function until(pred, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(1000); }
  return null;
}
const live = async () => (await getJson("/api/command")).units;
const unit = async (id) => (await live()).find((u) => u.id === id);
const order = async (id, ms) => until(async () => { const s = await getJson(`/api/orders/${id}`); return s.done ? s : null; }, ms);

const COPTER_ONLY = new Set(["STABILIZE", "ALT_HOLD", "POSHOLD", "BRAKE", "LAND", "DRIFT", "SPORT", "FLIP"]);

console.log("scdrone mixed-fleet check\n");

// 1. Registration, by the class each vehicle reports.
const registry = await until(async () => {
  const { units } = await getJson("/api/units");
  const plane = units.find((u) => u.vehicle_class === "fixed_wing" && u.connected);
  const rover = units.find((u) => u.vehicle_class === "rover" && u.connected);
  const copter = units.find((u) => u.vehicle_class === "multicopter" && u.connected);
  return plane && rover && copter ? { plane, rover, copter } : null;
}, 90_000);
if (!registry) {
  const { units } = await getJson("/api/units");
  record("plane and rover registered", false, units.map((u) => `${u.name}:${u.vehicle_class}:${u.connected ? "live" : "silent"}`).join(" "));
  process.exit(1);
}
const { plane, rover, copter } = registry;
record("registered as what they are", true, `${plane.name} fixed_wing · ${rover.name} rover · ${copter.name} multicopter`);

// 2. Mode names from each vehicle's own table.
const [p0, r0] = [await unit(plane.id), await unit(rover.id)];
record("modes named per vehicle", p0.mode != null && r0.mode != null && !COPTER_ONLY.has(p0.mode) && !COPTER_ONLY.has(r0.mode),
  `plane ${p0.mode} · rover ${r0.mode}`);

// 3. Refusals.
const refusals = [
  ["rover takeoff", await post({ verb: "takeoff", units: [rover.id], alt: 20 })],
  ["rover land", await post({ verb: "land", units: [rover.id] })],
  ["plane look_at", await post({ verb: "look_at", units: [plane.id], at: p0.position })],
  ["plane tight orbit", await post({ verb: "orbit", units: [plane.id], around: p0.position, radius: 30 })],
];
const allRefused = refusals.every(([, r]) => r.verdict === "violate" && JSON.stringify(r.violations).includes("unsupported"));
record("unsupported orders refused", allRefused, refusals.map(([n, r]) => `${n}:${r.verdict}`).join(" "));
console.log(`      e.g. ${refusals[0][1].violations?.[0]?.message ?? JSON.stringify(refusals[0][1])}`);

// Wait until the autopilots will arm — a cold SITL refuses for a while.
await until(async () => { const us = await live(); return [plane.id, rover.id].every((id) => us.find((u) => u.id === id)?.prearm_ok); }, 120_000);

// 4. Rover: drive 30 m north, then halt → HOLD.
const drive = await post({ verb: "move", units: [rover.id], bearingDeg: 0, distanceM: 30 });
const driven = await order(drive.order_id, 120_000);
record("rover drives", driven?.units[0].state === "arrived", driven ? `${driven.units[0].state}${driven.units[0].detail ? ` (${driven.units[0].detail})` : ""}` : "no result");
await post({ verb: "halt", units: [rover.id] });
const held = await until(async () => { const u = await unit(rover.id); return u.mode === "HOLD" ? u : null; }, 15_000);
record("rover halt is HOLD", !!held, held ? "HOLD" : `mode ${(await unit(rover.id)).mode}`);

// 5. Plane: take off, halt → LOITER, land → RTL.
const up = await post({ verb: "takeoff", units: [plane.id], alt: 50 });
const climbed = await until(async () => { const u = await unit(plane.id); return u.alt_rel_m > 30 ? u : null; }, 90_000);
record("plane takes off", !!climbed, climbed ? `${climbed.alt_rel_m.toFixed(0)} m, mode ${climbed.mode}` : `still at ${(await unit(plane.id)).alt_rel_m} m, mode ${(await unit(plane.id)).mode}; order ${JSON.stringify((await getJson(`/api/orders/${up.order_id}`)).units?.[0])}`);
if (climbed) {
  await post({ verb: "halt", units: [plane.id] });
  const loiter = await until(async () => { const u = await unit(plane.id); return u.mode === "LOITER" ? u : null; }, 15_000);
  record("plane halt is LOITER", !!loiter, loiter ? "LOITER (circling)" : `mode ${(await unit(plane.id)).mode}`);
  await post({ verb: "land", units: [plane.id] });
  const rtl = await until(async () => { const u = await unit(plane.id); return u.mode === "RTL" ? u : null; }, 15_000);
  record("plane land is RTL", !!rtl, rtl ? "RTL (home to land)" : `mode ${(await unit(plane.id)).mode}`);
}

// 6. The copter's halt is unchanged.
const cup = await post({ verb: "takeoff", units: [copter.id], alt: 15 });
await order(cup.order_id, 60_000);
await post({ verb: "halt", units: [copter.id] });
const brake = await until(async () => { const u = await unit(copter.id); return u.mode === "BRAKE" ? u : null; }, 15_000);
record("copter halt is BRAKE", !!brake, brake ? "BRAKE" : `mode ${(await unit(copter.id)).mode}`);
await post({ verb: "land", units: [copter.id] });

const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? "✗" : "✓"} ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
