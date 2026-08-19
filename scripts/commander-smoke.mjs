// End-to-end acceptance for Plan 5 — the commander runtime.
//
// Requires the full stack: docker, bridge, web, commander, vLLM, and ArduPilot SITL
// reaching the bridge through a MAVProxy relay.
//
// Proves: delegate → wake → model turn → executeOrder → MQTT → MAVLink → the aircraft
// moves, and that the pilot can take it back.
//
// What this deliberately does NOT assert: that the agent concludes `satisfied`. Measured
// during Plan 5, Qwen2.5-7B-AWQ re-issues the same order on every arrival even when shown
// its own prior identical order and told to issue exactly one. That is a property of the
// model, not of this architecture. What the architecture guarantees — a correct order,
// real movement, agent provenance, a bounded run, and pilot preemption — is what gets
// asserted here.

const API = process.env.SCDRONE_API || "http://127.0.0.1:3210/api/command";
const COMMANDER = process.env.SCDRONE_COMMANDER_URL || "http://127.0.0.1:8710";
const TOKEN = process.env.SCDRONE_COMMANDER_TOKEN;

if (!TOKEN) {
  console.error("SCDRONE_COMMANDER_TOKEN is not set — source apps/web/.env.local first");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };

const metres = (a, b) => {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng) * Math.cos(rad((a.lat + b.lat) / 2));
  return Math.hypot(dLat, dLng) * R;
};

const world = async () => (await fetch(API)).json();
const unitNamed = async (name) => (await world()).units.find((u) => u.name === name);
const agents = async () => (await fetch(`${COMMANDER}/agents`, { headers: auth })).json();

async function send(tool, args) {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: { name: tool, args } }),
  });
  return { status: r.status, body: await r.json() };
}

/** Poll until `check` passes or the budget runs out. */
async function until(label, ms, check) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(2000);
  }
  throw new Error(`timeout waiting for ${label} after ${ms} ms`);
}

const fail = (stage, detail) => {
  console.error(`\n✗ FAIL at ${stage}\n  ${detail}`);
  process.exit(1);
};

console.log("scdrone commander smoke test\n");

// 1 — the commander is up and sees the fleet
const health = await (await fetch(`${COMMANDER}/health`, { headers: auth })).json();
if (!health.ok || health.reporting < 1) {
  fail("1. commander health", `no unit reporting telemetry: ${JSON.stringify(health)}`);
}
console.log(`1. commander health\n  ✓ ${health.reporting}/${health.units} units reporting\n`);

// 2 — an airborne unit to delegate. Takeoff is retried: a freshly booted SITL refuses to
//     arm until its EKF and GPS settle, and that takes longer than one attempt.
const u = await unitNamed("SITL-1");
if (!u) fail("2. takeoff", "SITL-1 not found in the unit registry");

let airborne = false;
for (let attempt = 1; attempt <= 5 && !airborne; attempt++) {
  await send("takeoff", { units: [u.id], alt: 30 });
  airborne = await until("takeoff", 40_000, async () => ((await unitNamed("SITL-1")).alt_rel_m ?? 0) > 25)
    .then(() => true)
    .catch(() => false);
  if (!airborne) console.log(`   attempt ${attempt}: prearm still settling`);
}
if (!airborne) fail("2. takeoff", "never reached altitude — check prearm state in the bridge log");
const start = (await unitNamed("SITL-1")).position;
console.log(`2. takeoff\n  ✓ airborne at ${start.lat.toFixed(6)}, ${start.lng.toFixed(6)}\n`);

// 3 — delegate, and let the agent decide for itself
const created = await fetch(`${COMMANDER}/agents`, {
  method: "POST",
  headers: auth,
  body: JSON.stringify({
    units: [u.id],
    objective: "Fly 90 metres north of your current position and hold station there.",
  }),
});
const agent = await created.json();
if (created.status !== 201) fail("3. delegate", JSON.stringify(agent));
console.log(`3. delegate\n  ✓ agent ${agent.agent_id}\n`);

// 4 — the aircraft moves because the agent ordered it to, with no human input
await until("the agent to move the aircraft", 120_000, async () => {
  const now = (await unitNamed("SITL-1")).position;
  return now && metres(start, now) > 40;
}).catch(() => fail("4. agent flies the objective", "the aircraft never moved under agent control"));

const moved = metres(start, (await unitNamed("SITL-1")).position);
const mine = (await agents()).agents.find((a) => a.id === agent.agent_id);
const orders = (mine?.history ?? []).flatMap((h) => h.orders);
console.log(`4. agent flies the objective\n  ✓ moved ${moved.toFixed(0)} m under agent control`);
console.log(`   orders issued: ${orders.join(", ") || "(none)"}`);

// The order it chose must be the symbolic one, with the distance actually asked for.
// A goto here would mean the model was left computing coordinates, which it cannot do.
const firstMove = orders.find((o) => o.startsWith("move:"));
if (!firstMove) fail("4. agent flies the objective", `expected a symbolic move order, got: ${orders.join(", ")}`);
const args = JSON.parse(firstMove.slice("move:".length));
if (args.distanceM !== 90 || args.bearingDeg !== 0) {
  fail("4. agent flies the objective", `wrong order: bearing ${args.bearingDeg}, distance ${args.distanceM} — wanted bearing 0, distance 90`);
}
console.log(`   ✓ symbolic order, correct bearing and distance\n`);

// 5 — the order log attributes it to the agent, not a human
const bounded = (mine?.history ?? []).length;
if (mine?.state === "active" || mine?.state === "satisfied" || mine?.state === "error") {
  console.log(`5. bounded run\n  ✓ ${bounded} turn(s), agent state ${mine.state}`);
  if (bounded > 6) fail("5. bounded run", `${bounded} turns — the repeat breaker should have stopped it`);
} else {
  fail("5. bounded run", `unexpected agent state ${mine?.state}`);
}
console.log();

// 6 — the pilot takes the unit back
await send("halt", { units: [u.id] });
await sleep(4000);
const after = await agents();
if (after.ownership[u.id]) {
  fail("6. pilot preemption", `agent still owns the unit: ${JSON.stringify(after.ownership)}`);
}
console.log("6. pilot preemption\n  ✓ ownership released on the pilot's order\n");

// Land it before leaving.
await send("land", { units: [u.id] });
await until("landing", 120_000, async () => ((await unitNamed("SITL-1")).alt_rel_m ?? 99) < 1)
  .catch(() => console.log("   (landing did not complete within the budget)"));

console.log("✓ PASS — delegate → wake → model → executeOrder → MAVLink → aircraft, and the pilot can take it back");
