#!/usr/bin/env node
// Survey — three copters fly a zone in lanes as one job, and one is taken back mid-job.
// SITL only.
//
//   node scripts/survey-check.mjs        (any stack with 4+ SITL copters; desktop or Docker)
//
// Checks:
//   1. a unit with no camera is refused a survey, with the reason
//   2. three surveyors take off and survey a zone; progress counts lanes
//   3. the pilot takes one back mid-survey: it is superseded, and its lanes are still flown
//   4. the order finishes with every lane flown and the other two arrived
//   5. nothing came closer than the spacing floor, measured each second
//
// Uses the first four registered units. Zero dependencies.

const BASE = process.env.SCDRONE_URL ?? "http://127.0.0.1:3210";
const ZONE = "survey-check field";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = async (p) => (await fetch(`${BASE}${p}`)).json();
const send = async (method, p, body) =>
  (await fetch(`${BASE}${p}`, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
const post = (command) => send("POST", "/api/command", { command });

const results = [];
const record = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "✓" : "✗"} ${name.padEnd(34)} ${detail}`); };

const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const dist = (a, b) => {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const offset = (p, north, east) => ({
  lat: p.lat + (north / R) * (180 / Math.PI),
  lng: p.lng + (east / (R * Math.cos(rad(p.lat)))) * (180 / Math.PI),
});
async function until(pred, ms, every = 1000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(every); }
  return null;
}
const live = async () => (await getJson("/api/command")).units;

console.log("scdrone survey check\n");

const units = (await live()).filter((u) => u.position).sort((a, b) => a.sysid - b.sysid).slice(0, 4);
if (units.length < 4) { console.log(`needs 4 live units, found ${units.length}`); process.exit(1); }
const [s1, s2, s3, bare] = units;
const crew = [s1, s2, s3];

// Loadout: three surveyors and one bare airframe.
for (const u of crew) await send("PATCH", `/api/units/${u.id}`, { loadout: ["camera"] });
await send("PATCH", `/api/units/${bare.id}`, { loadout: [] });

// A zone just north of the row the units stand in: 160 m × 75 m.
const home = (await getJson("/api/site").catch(() => null))?.home ?? s1.position;
for (const z of (await getJson("/api/zones")).zones) if (z.name === ZONE) await fetch(`${BASE}/api/zones/${z.id}`, { method: "DELETE" });
const corners = [offset(home, 40, -30), offset(home, 40, 130), offset(home, 115, 130), offset(home, 115, -30)];
const created = await send("POST", "/api/zones", { name: ZONE, polygon: corners.map((p) => [p.lat, p.lng]) });
if (!created.zone) { console.log("could not create the zone:", JSON.stringify(created)); process.exit(1); }

// 1. No camera, no survey.
const refused = await post({ verb: "survey", units: [bare.id], zone: ZONE });
record("bare airframe refused", refused.verdict === "violate" && /unsupported.*camera/.test(JSON.stringify(refused.violations)),
  refused.violations?.[0]?.message ?? refused.verdict);

// Ready to arm, and held — a cold SITL's pre-arm bit goes up before ARM stops failing.
let since = null;
await until(async () => {
  const ok = (await live()).filter((u) => crew.some((c) => c.id === u.id)).every((u) => u.prearm_ok);
  since = ok ? (since ?? Date.now()) : null;
  return since && Date.now() - since > 15_000;
}, 180_000);

// A survey is refused on the ground — taking off is its own order.
const grounded = await post({ verb: "survey", units: [s1.id], zone: ZONE });
record("grounded aircraft refused", grounded.verdict === "violate" && /on_ground/.test(JSON.stringify(grounded.violations)),
  grounded.violations?.[0]?.message ?? grounded.verdict);

// 2. Up, then survey. A freshly booted SITL can still refuse ARM after its pre-arm bit
// says ready (CLAUDE.md), so a refused takeoff is retried a couple of times.
let airborne = [];
let states = "";
for (let attempt = 0; attempt < 3 && airborne.length < crew.length; attempt++) {
  if (attempt) await sleep(10_000);
  const todo = crew.filter((u) => !airborne.includes(u.id)).map((u) => u.id);
  const up = await post({ verb: "takeoff", units: todo, alt: 30 });
  const climbed = await getJson(`/api/orders/${up.order_id}?wait=90`);
  airborne.push(...climbed.units.filter((u) => u.state === "arrived").map((u) => u.unitId));
  states = climbed.units.map((u) => `${u.state}${u.detail ? ` (${u.detail})` : ""}`).join(" · ");
}
record("surveyors airborne", airborne.length === crew.length, `${airborne.length}/${crew.length} · last: ${states}`);
if (airborne.length < crew.length) { await post({ verb: "land", units: crew.map((u) => u.id) }); process.exit(1); }

const order = await post({ verb: "survey", units: crew.map((u) => u.id), zone: ZONE, alt: 30 });
const total = order.status?.progress?.total;
record("survey accepted", order.verdict === "pass" && total > 0, `${order.verdict}, ${total} lanes`);
if (order.verdict !== "pass") process.exit(1);

// 3–5. Fly it; take s3 back at a third of the way; watch spacing throughout.
let closest = { d: Infinity, pair: "", t: 0 };
let tookBack = null;
let last = "";
const t0 = Date.now();
const final = await until(async () => {
  const [s, us] = await Promise.all([getJson(`/api/orders/${order.order_id}`), live()]);
  const flying = us.filter((u) => u.position && u.alt_rel_m > 2);
  for (let i = 0; i < flying.length; i++) for (let j = i + 1; j < flying.length; j++) {
    const d = Math.hypot(dist(flying[i].position, flying[j].position), flying[i].alt_rel_m - flying[j].alt_rel_m);
    if (d < closest.d) closest = { d, pair: `${flying[i].name}↔${flying[j].name}`, t: Math.round((Date.now() - t0) / 1000) };
  }
  const line = `${s.progress.done}/${s.progress.total} lanes · ${s.units.map((u) => `${u.state}${u.detail ? ` (${u.detail})` : ""}`).join(" · ")}`;
  if (line !== last) { console.log(`      ${Math.round((Date.now() - t0) / 1000)}s  ${line}`); last = line; }
  if (!tookBack && s.progress.done >= Math.ceil(s.progress.total / 3)) {
    const p = us.find((u) => u.id === s3.id);
    tookBack = { at: s.progress.done, left: s.units.find((u) => u.unitId === s3.id)?.detail };
    // Straight up, clear of every lane — how an operator gets one out of the way without
    // crossing anyone's path. TAKEBACK=east sends it 60 m sideways at survey height
    // instead, across the lanes, to see what that does.
    if (process.env.TAKEBACK === "east") await post({ verb: "goto", units: [s3.id], at: offset(p.position, 0, 60) });
    else await post({ verb: "goto", units: [s3.id], at: p.position, alt: 50 });
  }
  return s.done ? s : null;
}, 600_000);

if (!final) {
  record("survey finished", false, `timed out: ${last}`);
} else {
  const by = (id) => final.units.find((u) => u.unitId === id);
  record("taken back mid-survey", !!tookBack && by(s3.id).state === "superseded",
    tookBack ? `at ${tookBack.at} lanes, it had ${tookBack.left ?? "?"} → ${by(s3.id).state}` : "never");
  record("every lane flown", final.progress.done === final.progress.total,
    `${final.progress.done}/${final.progress.total}${final.progress.skipped ? `, ${final.progress.skipped} skipped: ${by(s1.id).detail}` : ""}`);
  record("the others arrived", [s1, s2].every((u) => by(u.id).state === "arrived"),
    [s1, s2].map((u) => `${u.name}: ${by(u.id).state}`).join(", "));
}
record("spacing held", closest.d >= 5 - 0.5, `closest approach ${closest.d.toFixed(1)} m, ${closest.pair} at ${closest.t}s (floor 5 m)`);

await post({ verb: "land", units: crew.map((u) => u.id) });
const failed = results.filter((x) => !x).length;
console.log(`\n${failed ? "✗" : "✓"} ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
