// End-to-end acceptance test for Plan 2.
//
// Requires: docker compose up, the bridge running, the web app running, and ArduPilot
// SITL reaching the bridge through a MAVProxy relay (the bridge never requests
// telemetry streams itself — see packages/bridge/README.md).
//
// Proves the whole chain: HTTP → envelope → dispatch → MQTT → MAVLink → vehicle moves.

const API = process.env.SCDRONE_API || "http://127.0.0.1:3210/api/command";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function world() {
  const r = await fetch(API);
  if (!r.ok) throw new Error(`GET ${API} → ${r.status}`);
  return r.json();
}

async function send(tool, args) {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: { name: tool, args } }),
  });
  return { status: r.status, body: await r.json() };
}

/** Metres between two lat/lngs. */
function metres(a, b) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function waitFor(label, predicate, timeoutMs = 60_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const w = await world();
    last = w;
    if (predicate(w)) { console.log(`  ✓ ${label}`); return w; }
    await sleep(2000);
  }
  console.error(`  last world seen: ${JSON.stringify(last?.units?.[0] ?? null)}`);
  throw new Error(`timeout waiting for: ${label}`);
}

const fail = (msg) => { console.error(`\n✗ ${msg}`); process.exit(1); };

(async () => {
  console.log("scdrone SITL smoke test\n");

  console.log("1. telemetry is flowing");
  const w0 = await waitFor("a unit reports a position", (w) => w.units.some((u) => u.position), 45_000)
    .catch(() => fail("no telemetry — is SITL running WITH a MAVProxy relay to udp:14550?"));
  const unit = w0.units.find((u) => u.position);
  console.log(`   ${unit.name} at ${unit.position.lat.toFixed(6)}, ${unit.position.lng.toFixed(6)} · battery ${unit.battery_pct}%`);
  const home = unit.position;

  console.log("\n2. the envelope refuses an illegal altitude");
  const bad = await send("takeoff", { units: [unit.id], alt: 900 });
  if (bad.status !== 422 || bad.body.verdict !== "violate") {
    fail(`expected 422/violate, got ${bad.status}/${bad.body.verdict}: ${JSON.stringify(bad.body)}`);
  }
  const rule = bad.body.violations?.[0]?.rule;
  if (rule !== "alt_ceiling") fail(`expected alt_ceiling, got "${rule}": ${JSON.stringify(bad.body.violations)}`);
  console.log(`   ✓ refused: ${bad.body.violations[0].message}`);

  console.log("\n3. takeoff to 20 m");
  const t = await send("takeoff", { units: [unit.id], alt: 20 });
  if (t.body.verdict !== "pass") fail(`takeoff rejected: ${JSON.stringify(t.body)}`);
  await waitFor("airborne above 15 m",
    (w) => (w.units.find((u) => u.id === unit.id)?.alt_rel_m ?? 0) > 15, 120_000);

  console.log("\n4. goto 60 m north");
  const dest = { lat: home.lat + 0.00054, lng: home.lng };
  const g = await send("goto", { units: [unit.id], lat: dest.lat, lng: dest.lng, alt: 20 });
  if (g.body.verdict !== "pass") fail(`goto rejected: ${JSON.stringify(g.body)}`);
  await waitFor("arrived within 15 m of the destination", (w) => {
    const u = w.units.find((x) => x.id === unit.id);
    return u?.position && metres(u.position, dest) < 15;
  }, 120_000);

  console.log("\n5. land");
  const l = await send("land", { units: [unit.id] });
  if (l.body.verdict !== "pass") fail(`land rejected: ${JSON.stringify(l.body)}`);
  await waitFor("on the ground below 1 m",
    (w) => (w.units.find((u) => u.id === unit.id)?.alt_rel_m ?? 99) < 1, 120_000);

  console.log("\n✓ PASS — HTTP → envelope → dispatch → MQTT → MAVLink → vehicle");
})().catch((err) => fail(err.message));
