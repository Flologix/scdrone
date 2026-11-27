#!/usr/bin/env node
// Link check — is each aircraft fit to be commanded? A preflight go/no-go, no motion.
//
// The first thing to run against a real aircraft, before anything is armed. It watches
// telemetry for a few seconds and judges each aircraft on what the platform needs to fly
// it safely: a steady stream, a real GPS fix, a healthy EKF, battery above the reserve,
// and a position inside the geofence.
//
//   node scripts/link-check.mjs              # telemetry only — receives, never sends
//   node scripts/link-check.mjs --commands   # also prove the uplink
//
// --commands sends one `halt` per aircraft — a mode change to BRAKE, which moves nothing —
// and waits for the autopilot's acknowledgement to come back. ACCEPTED or not, an ack
// proves the whole command path: HTTP → MQTT → bridge → radio → autopilot → radio → back.
// Only aircraft on the ground and disarmed are sent anything.
//
// Zero dependencies.

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const WATCH_MS = Number(process.env.WATCH_MS ?? 6000);
const withCommands = process.argv.includes("--commands");

const R = 6371008.8, rad = (d) => (d * Math.PI) / 180;
function dist(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (path) => (await fetch(`${BASE}${path}`)).json();

const env = (await getJson("/api/site").catch(() => null)) ?? {};

// Watch: count distinct samples per unit, to measure the real telemetry rate.
const seen = new Map();
const end = Date.now() + WATCH_MS;
let last = [];
while (Date.now() < end) {
  last = (await getJson("/api/command")).units;
  for (const u of last) {
    if (u.telemetry_age_ms == null) continue;
    const stamp = Date.now() - u.telemetry_age_ms;
    const s = seen.get(u.id) ?? new Set();
    s.add(Math.round(stamp / 50));
    seen.set(u.id, s);
  }
  await sleep(100);
}

const home = env.home ?? null;
const reserve = env.battery_reserve_pct ?? 20;
const fence = env.geofence_radius_m ?? null;

console.log(`scdrone link check · watched ${WATCH_MS / 1000} s\n`);
const verdicts = [];
for (const u of last) {
  const checks = [];
  const add = (ok, label, warn = false) => checks.push({ ok, warn, label });
  const hz = (seen.get(u.id)?.size ?? 0) / (WATCH_MS / 1000);
  if (u.telemetry_age_ms == null) {
    console.log(`  — ${u.name} (sysid ${u.sysid}): registered, never heard from\n`);
    continue;
  }
  add(u.telemetry_age_ms < 2000, `telemetry ${hz.toFixed(1)} Hz, last ${u.telemetry_age_ms} ms ago`);
  add(hz >= 1, `rate ≥ 1 Hz`, hz < 2);
  add((u.gps_fix ?? 0) >= 3, `GPS fix ${u.gps_fix ?? "?"} (3 = 3D, 4+ = DGPS/RTK)`);
  add((u.gps_sats ?? 0) >= 8, `${u.gps_sats ?? "?"} satellites`, (u.gps_sats ?? 0) < 10);
  add(u.ekf_ok === true, `EKF ${u.ekf_ok === true ? "has a global position" : "not ready"}`);
  // The autopilot's own verdict. Unreported (null) is a warning, not a failure: some
  // firmware does not send it, and the arm attempt will say why if it refuses.
  if (!u.armed) {
    checks.push({ ok: u.prearm_ok !== false, warn: u.prearm_ok == null,
      label: u.prearm_ok == null ? "pre-arm not reported" : u.prearm_ok ? "pre-arm checks pass" : "pre-arm checks failing — the aircraft will refuse to arm" });
  }
  add((u.battery_pct ?? 0) > reserve, `battery ${u.battery_pct}% (reserve ${reserve}%)`);
  if (home && fence && u.position) {
    const d = dist(home, u.position);
    add(d <= fence, `${d.toFixed(0)} m from home, fence ${fence} m`);
  }
  add(u.mode != null, `mode ${u.mode ?? "unknown"}`);
  checks.push({ ok: true, warn: u.armed, label: u.armed ? "ARMED" : "disarmed" });

  const go = checks.every((c) => c.ok);
  verdicts.push({ u, go });
  console.log(`  ${go ? "GO   " : "NO-GO"} ${u.name} (sysid ${u.sysid})`);
  for (const c of checks) console.log(`        ${c.ok ? (c.warn ? "!" : "✓") : "✗"} ${c.label}`);
  console.log();
}

if (withCommands) {
  console.log("uplink (one halt each, aircraft on the ground only):\n");
  for (const { u } of verdicts) {
    if (u.armed || (u.alt_rel_m ?? 0) > 1) {
      console.log(`  — ${u.name}: skipped, not on the ground and disarmed`);
      continue;
    }
    const r = await fetch(`${BASE}/api/command`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ command: { verb: "halt", units: [u.id] } }),
    }).then((x) => x.json());
    let ack = null;
    const until = Date.now() + 5000;
    while (!ack && Date.now() < until) {
      const s = await getJson(`/api/orders/${r.order_id}`);
      ack = (s.events ?? []).find((e) => e.kind === "ack");
      if (!ack) await sleep(200);
    }
    const t = ack ? ack.at - r.status.issuedAt : null;
    console.log(`  ${ack ? "✓" : "✗"} ${u.name}: ${ack ? `${ack.text} after ${t} ms` : "no acknowledgement in 5 s — the uplink is not reaching the autopilot"}`);
    if (ack) verdicts.find((v) => v.u.id === u.id).uplink = true;
    else verdicts.find((v) => v.u.id === u.id).go = false;
  }
  console.log();
}

const nogo = verdicts.filter((v) => !v.go);
console.log(nogo.length === 0 && verdicts.length > 0
  ? `GO — ${verdicts.length} aircraft fit to command`
  : `NO-GO — ${nogo.map((v) => v.u.name).join(", ") || "no aircraft heard"}`);
process.exit(nogo.length === 0 && verdicts.length > 0 ? 0 : 1);
