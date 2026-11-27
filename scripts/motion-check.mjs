#!/usr/bin/env node
// Motion acceptance — does every verb make the aircraft do what its name says?
//
// sitl-smoke.mjs proves the chain works with one aircraft and a 15 m tolerance. This
// asks the stricter question, with every reporting aircraft at once: does each one end
// up where plan() said, does the group keep its spacing on the way, and do the verbs
// that are not "fly to a point" — orbit, follow, look_at, halt — actually behave as
// orbiting, following, turning and stopping?
//
// Requires the stack (dev-up.sh) and SITL (sitl-up.sh N, N ≥ 2) to be running.
//
//   node scripts/motion-check.mjs              # every check
//   node scripts/motion-check.mjs orbit follow # just these (takeoff and land always run)
//
// Zero dependencies, like the other scripts.

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const ARRIVE_M = Number(process.env.ARRIVE_M ?? 2.5);
const ALT_TOL_M = 1.5;
const MIN_SEP_M = Number(process.env.MIN_SEP_M ?? 4);

// ── geodesy (spherical; ample at these distances) ──────────────────────────────
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;
function dist(a, b) {
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) -
    Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
function offset(p, bearingDeg, m) {
  const d = m / R, b = rad(bearingDeg), lat1 = rad(p.lat), lng1 = rad(p.lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(b));
  const lng2 = lng1 + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: deg(lat2), lng: deg(lng2) };
}
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
const centroid = (ps) => ({ lat: ps.reduce((s, p) => s + p.lat, 0) / ps.length, lng: ps.reduce((s, p) => s + p.lng, 0) / ps.length });

// ── http ───────────────────────────────────────────────────────────────────────
async function world() {
  const r = await fetch(`${BASE}/api/command`);
  return (await r.json()).units.filter((u) => u.position && u.telemetry_age_ms != null && u.telemetry_age_ms < 3000);
}
async function order(command) {
  const r = await fetch(`${BASE}/api/command`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ command }),
  });
  const body = await r.json();
  if (body.verdict !== "pass") {
    const why = [...(body.violations ?? []), ...(body.reasons ?? [])].map((v) => v.message).join("; ");
    throw new Error(`${command.verb} ${body.verdict}: ${why || body.error || "?"}`);
  }
  return body;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimum pairwise separation, sampled continuously in the background for the whole run.
let minSep = { m: Infinity, at: "" };
let phase = "";
let sampling = true;
async function sampleSeparation(ids) {
  while (sampling) {
    const us = (await world().catch(() => [])).filter((u) => ids.includes(u.id) && u.alt_rel_m > 2);
    for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++) {
      const horiz = dist(us[i].position, us[j].position);
      const sep = Math.hypot(horiz, us[i].alt_rel_m - us[j].alt_rel_m);
      if (sep < minSep.m) minSep = { m: sep, at: `${phase}: ${us[i].name}↔${us[j].name}` };
    }
    await sleep(250);
  }
}

/** Poll until pred(units) holds or timeout. Returns the last snapshot either way. */
async function until(ids, pred, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = (await world()).filter((u) => ids.includes(u.id));
    if (last.length === ids.length && pred(last)) return { ok: true, units: last };
    await sleep(400);
  }
  return { ok: false, units: last };
}

/** Wait until every unit is within ARRIVE_M of its planned target and nearly still. */
async function arrive(ids, targets, timeoutMs = 90_000) {
  const byId = new Map(targets.map((t) => [t.unitId, t]));
  const res = await until(ids, (us) => us.every((u) => {
    const t = byId.get(u.id);
    if (!t?.at) return true;
    const altOk = t.altRelM == null || Math.abs(u.alt_rel_m - t.altRelM) < ALT_TOL_M;
    return dist(u.position, t.at) < ARRIVE_M && altOk && (u.speed_mps ?? 0) < 0.6;
  }), timeoutMs);
  const errs = res.units.map((u) => {
    const t = byId.get(u.id);
    return t?.at ? `${u.name} ${dist(u.position, t.at).toFixed(1)}m` : `${u.name} -`;
  });
  return { ok: res.ok, detail: errs.join(", "), units: res.units };
}

// ── checks ─────────────────────────────────────────────────────────────────────
const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(10)} ${detail}`);
}

const CHECKS = {
  async goto(ids) {
    const us = await world();
    const c = centroid(us.filter((u) => ids.includes(u.id)).map((u) => u.position));
    const body = await order({ verb: "goto", units: ids, at: offset(c, 0, 80) });
    const r = await arrive(ids, body.targets);
    record("goto", r.ok, r.detail);
  },

  async move(ids) {
    const body = await order({ verb: "move", units: ids, bearingDeg: 90, distanceM: 60, alt: 30 });
    const r = await arrive(ids, body.targets);
    record("move", r.ok, `${r.detail} (alt → 30)`);
  },

  async form_up(ids) {
    for (const shape of ["wedge", "column", "square"]) {
      const body = await order({ verb: "form_up", units: ids, shape });
      const r = await arrive(ids, body.targets);
      record(`form ${shape}`, r.ok, r.detail);
    }
  },

  async look_at(ids) {
    const us = (await world()).filter((u) => ids.includes(u.id));
    // A point well off to the west-south-west, so the expected headings differ from
    // whatever the units are pointing at now and from each other.
    const target = offset(centroid(us.map((u) => u.position)), 245, 150);
    await order({ verb: "look_at", units: ids, at: target });
    const r = await until(ids, (us2) => us2.every((u) => u.heading_deg != null &&
      angDiff(u.heading_deg, bearing(u.position, target)) < 10), 20_000);
    const detail = r.units.map((u) => `${u.name} off by ${u.heading_deg == null ? "?" : angDiff(u.heading_deg, bearing(u.position, target)).toFixed(0)}°`).join(", ");
    record("look_at", r.ok, detail);
  },

  async orbit(ids) {
    const us = (await world()).filter((u) => ids.includes(u.id));
    const around = centroid(us.map((u) => u.position));
    const radius = 40;
    await order({ verb: "orbit", units: ids, around, radius });
    // Give them time to reach the ring, then watch: an orbit means staying on the ring
    // AND travelling around it.
    await until(ids, (u2) => u2.every((u) => Math.abs(dist(u.position, around) - radius) < 5), 60_000);
    const start = new Map((await world()).map((u) => [u.id, bearing(around, u.position)]));
    let worstRing = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 20_000) {
      for (const u of (await world()).filter((x) => ids.includes(x.id))) {
        worstRing = Math.max(worstRing, Math.abs(dist(u.position, around) - radius));
      }
      await sleep(500);
    }
    const end = (await world()).filter((u) => ids.includes(u.id));
    const swept = end.map((u) => angDiff(bearing(around, u.position), start.get(u.id)));
    const ok = worstRing < 6 && swept.every((s) => s > 30);
    record("orbit", ok, `swept ${swept.map((s) => s.toFixed(0) + "°").join("/")} in 20 s, worst ring error ${worstRing.toFixed(1)} m`);
  },

  async follow(ids) {
    const [leader, ...followers] = ids;
    await order({ verb: "follow", units: followers, target: leader });
    await sleep(3000);
    const before = (await world()).find((u) => u.id === leader).position;
    // Move the leader somewhere new; the followers must come along.
    const body = await order({ verb: "move", units: [leader], bearingDeg: 200, distanceM: 70 });
    await arrive([leader], body.targets);
    await sleep(8000);
    const us = (await world()).filter((u) => ids.includes(u.id));
    const L = us.find((u) => u.id === leader);
    const gaps = us.filter((u) => u.id !== leader).map((u) => dist(u.position, L.position));
    const ok = gaps.every((g) => g < 25 && g >= MIN_SEP_M) && dist(before, L.position) > 60;
    record("follow", ok, `followers ${gaps.map((g) => g.toFixed(1) + "m").join("/")} from leader after it moved 70 m`);
  },

  async halt(ids) {
    const us = (await world()).filter((u) => ids.includes(u.id));
    await order({ verb: "move", units: ids, bearingDeg: 0, distanceM: 200 });
    await until(ids, (u2) => u2.every((u) => (u.speed_mps ?? 0) > 4), 20_000);
    const t = Date.now();
    await order({ verb: "halt", units: ids });
    const r = await until(ids, (u2) => u2.every((u) => (u.speed_mps ?? 9) < 0.5), 15_000);
    const p1 = new Map(r.units.map((u) => [u.id, u.position]));
    await sleep(4000);
    const drift = (await world()).filter((u) => ids.includes(u.id)).map((u) => dist(u.position, p1.get(u.id)));
    const ok = r.ok && drift.every((d) => d < 1.5);
    record("halt", ok, `stopped in ${((Date.now() - t - 4000) / 1000).toFixed(1)} s, drift ${drift.map((d) => d.toFixed(1)).join("/")} m over 4 s`);
    void us;
  },
};

// ── run ────────────────────────────────────────────────────────────────────────
const wanted = process.argv.slice(2);
const order_ = ["goto", "move", "form_up", "look_at", "orbit", "follow", "halt"];
const run = wanted.length ? order_.filter((c) => wanted.includes(c)) : order_;

console.log("scdrone motion check\n");
const ids = (await world()).map((u) => u.id);
if (ids.length < 2) {
  console.error(`need ≥2 aircraft reporting, have ${ids.length}`);
  process.exit(1);
}
console.log(`  ${ids.length} aircraft · arrive ≤ ${ARRIVE_M} m · min separation ≥ ${MIN_SEP_M} m\n`);
// A full run costs SITL's simulated battery roughly 40%. Starting low ends with the
// envelope (correctly) queueing every order behind the battery reserve halfway through.
// A freshly booted aircraft refuses to arm until its pre-arm checks pass — and ArduPilot
// raises the pre-arm bit ~10 s before it will actually arm ("Need Position Estimate"), so
// wait for it to have held for 15 s, not merely to be set.
for (let held = 0, i = 0; held < 15_000 && i < 120; i++) {
  held = (await world()).every((u) => u.prearm_ok === true) ? held + 1000 : 0;
  await sleep(1000);
}
const low = (await world()).filter((u) => u.battery_pct < 60);
if (low.length) {
  console.error(`batteries too low for a full run: ${low.map((u) => `${u.name} ${u.battery_pct}%`).join(", ")} — restart SITL`);
  process.exit(1);
}
const sampler = sampleSeparation(ids);

try {
  phase = "takeoff";
  await order({ verb: "takeoff", units: ids, alt: 20 });
  const up = await until(ids, (us) => us.every((u) => Math.abs(u.alt_rel_m - 20) < ALT_TOL_M), 60_000);
  record("takeoff", up.ok, up.units.map((u) => `${u.name} ${u.alt_rel_m.toFixed(1)}m`).join(", "));
  if (!up.ok) throw new Error("takeoff failed; not continuing");

  for (const name of run) {
    phase = name;
    try {
      await CHECKS[name](ids);
    } catch (err) {
      record(name, false, `error: ${err.message}`);
    }
    // A clean slate between checks: anything still running (an orbit, a follow) stops.
    await order({ verb: "halt", units: ids }).catch(() => {});
    await sleep(2500);
  }
} finally {
  phase = "land";
  await order({ verb: "land", units: ids }).catch((e) => console.error(e.message));
  const down = await until(ids, (us) => us.every((u) => u.alt_rel_m < 1 && !u.armed), 120_000);
  record("land", down.ok, down.units?.map((u) => `${u.name} ${u.alt_rel_m.toFixed(1)}m ${u.armed ? "armed" : "disarmed"}`).join(", ") ?? "");
  sampling = false;
  await sampler;
  record("spacing", minSep.m >= MIN_SEP_M, `closest approach ${minSep.m.toFixed(1)} m (${minSep.at})`);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${failed.length ? "✗" : "✓"} ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
