// Records real footage of scdrone for the demo video: the running app, five SITL copters,
// driven through its real inputs — an MCP agent, and mouse/keyboard events on the map.
//
//   node director.mjs <outdir>        (stack on :3210, SITL copters ready, no zones)
//
// Writes <outdir>/frames/<ms>.jpg from Chromium's screencast, <outdir>/marks.json (scene
// timestamps, ms since recording began) and <outdir>/mcp.json (the agent's real replies).
// Nothing is staged: what is on screen is the app doing what these inputs ask.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import WebSocket from "ws";

const OUT = process.argv[2] ?? "footage";
const BASE = "http://127.0.0.1:3210";
const W = 1920, H = 1080;
const HOME = { lat: -35.363262, lng: 149.165237 };
const ZOOM = 18;
mkdirSync(`${OUT}/frames`, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const marks = {};
const mark = (name) => { marks[name] = Date.now() - T0; console.log(`[${((Date.now() - T0) / 1000).toFixed(1)}s] ${name}`); };

// ── map projection (MapLibre: 512 px tiles, centred on HOME at ZOOM) ──
const ws_ = 512 * 2 ** ZOOM;
const mx = (lng) => ((lng + 180) / 360) * ws_;
const my = (lat) => { const s = Math.sin((lat * Math.PI) / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * ws_; };
const screen = (p) => [W / 2 + mx(p.lng) - mx(HOME.lng), H / 2 + my(p.lat) - my(HOME.lat)];
const R = 6371008.8;
const off = (north, east) => ({ lat: HOME.lat + (north / R) * (180 / Math.PI), lng: HOME.lng + (east / (R * Math.cos((HOME.lat * Math.PI) / 180))) * (180 / Math.PI) });

// ── MCP agent ──
const mcpUrl = `${BASE}/api/mcp`;
let sid = null, rid = 0;
const mcpLog = [];
async function rpc(method, params) {
  const r = await fetch(mcpUrl, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(sid ? { "mcp-session-id": sid } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) });
  sid ??= r.headers.get("mcp-session-id");
  return r.json();
}
async function tool(name, args) {
  const body = JSON.parse((await rpc("tools/call", { name, arguments: args })).result.content[0].text);
  mcpLog.push({ at: Date.now() - T0, call: { name, arguments: args }, reply: body });
  return body;
}

// ── browser ──
const chrome = spawn("chromium", ["--headless=new", "--remote-debugging-port=9334", `--window-size=${W},${H}`, "--no-first-run", "--hide-scrollbars",
  `--user-data-dir=${OUT}/chrome`, "--use-gl=swiftshader", "--enable-unsafe-swiftshader", "about:blank"], { stdio: "ignore" });
let tabs;
for (let i = 0; i < 40; i++) { try { tabs = await (await fetch("http://127.0.0.1:9334/json")).json(); if (tabs.length) break; } catch {} await sleep(250); }
const ws = new WebSocket(tabs.find((t) => t.type === "page").webSocketDebuggerUrl, { maxPayload: 64 * 1024 * 1024 });
await new Promise((r) => ws.on("open", r));
let id = 0; const pending = new Map();
let frames = 0;
ws.on("message", (m) => {
  const d = JSON.parse(m);
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); return; }
  if (d.method === "Page.screencastFrame") {
    writeFileSync(`${OUT}/frames/${String(Date.now() - T0).padStart(7, "0")}.jpg`, Buffer.from(d.params.data, "base64"));
    frames++;
    ws.send(JSON.stringify({ id: ++id, method: "Page.screencastFrameAck", params: { sessionId: d.params.sessionId } }));
  }
});
const cdp = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const js = async (expr) => (await cdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;

let cur = [W / 2, H / 2];
const mouse = (type, x, y, button = "none", buttons = 0, mods = 0) =>
  cdp("Input.dispatchMouseEvent", { type, x, y, button, buttons, clickCount: type === "mouseMoved" ? 0 : 1, modifiers: mods });
/** Glide the (visible) cursor somewhere, as a person would. */
async function glide(x, y, ms = 600, buttons = 0) {
  const [x0, y0] = cur;
  const n = Math.max(6, Math.round(ms / 16));
  for (let i = 1; i <= n; i++) {
    const k = i / n, e = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
    await mouse("mouseMoved", x0 + (x - x0) * e, y0 + (y - y0) * e, buttons ? "left" : "none", buttons);
    await sleep(ms / n);
  }
  cur = [x, y];
}
async function click(x, y, button = "left", ms = 500) {
  await glide(x, y, ms);
  const b = button === "left" ? 1 : 2;
  await mouse("mousePressed", x, y, button, b); await sleep(90); await mouse("mouseReleased", x, y, button, 0); await sleep(160);
}
async function drag(x1, y1, x2, y2) {
  await glide(x1, y1, 500);
  await mouse("mousePressed", x1, y1, "left", 1);
  await glide(x2, y2, 900, 1);
  await mouse("mouseReleased", x2, y2, "left", 0); await sleep(200);
}
async function key(k, code = k, text) { await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, ...(text ? { text } : {}) }); await cdp("Input.dispatchKeyEvent", { type: "keyUp", key: k, code }); await sleep(110); }
async function type(s) { for (const ch of s) await key(ch, ch === " " ? "Space" : "Key" + ch.toUpperCase(), ch); }

const units = async () => (await (await fetch(`${BASE}/api/command`)).json()).units.sort((a, b) => a.sysid - b.sysid);
async function until(pred, ms) { const end = Date.now() + ms; while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(500); } return null; }

// ── go ──
await cdp("Page.enable"); await cdp("Runtime.enable");
await cdp("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: false });
await cdp("Page.navigate", { url: `${BASE}/` });
await sleep(8000);
// A visible cursor: headless Chromium draws none. It follows the real input events.
await js(`(() => {
  const c = document.createElement('div');
  c.innerHTML = '<svg width="26" height="26" viewBox="0 0 26 26"><path d="M3 2 L3 21 L8.5 16 L12 24 L15.5 22.5 L12 15 L19.5 15 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
  Object.assign(c.style, { position: 'fixed', left: '0', top: '0', zIndex: 99999, pointerEvents: 'none', transform: 'translate(${W / 2}px,${H / 2}px)' });
  document.body.appendChild(c);
  const ring = document.createElement('div');
  Object.assign(ring.style, { position: 'fixed', width: '36px', height: '36px', marginLeft: '-15px', marginTop: '-15px', borderRadius: '50%', border: '2px solid #E8A33D', zIndex: 99998, pointerEvents: 'none', opacity: 0, transition: 'opacity .35s, transform .35s' });
  document.body.appendChild(ring);
  addEventListener('pointermove', (e) => { c.style.transform = 'translate(' + e.clientX + 'px,' + e.clientY + 'px)'; }, true);
  addEventListener('pointerdown', (e) => {
    ring.style.left = e.clientX + 'px'; ring.style.top = e.clientY + 'px';
    ring.style.borderColor = e.button === 2 ? '#7FC8F8' : '#E8A33D';
    ring.style.transition = 'none'; ring.style.opacity = 1; ring.style.transform = 'scale(.4)';
    requestAnimationFrame(() => { ring.style.transition = 'opacity .45s, transform .45s'; ring.style.opacity = 0; ring.style.transform = 'scale(1.3)'; });
  }, true);
})()`);
await cdp("Page.startScreencast", { format: "jpeg", quality: 82, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
await sleep(1500);
mark("start");
await glide(980, 620, 800);
await sleep(1500);

// 1. An agent connects and sets the fleet up.
await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "claude-code", version: "1" } });
await fetch(mcpUrl, { method: "POST", headers: { "Content-Type": "application/json", "mcp-session-id": sid }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
mark("agent_connected");
await tool("get_fleet", {});
const crew = ["Aircraft 1", "Aircraft 2", "Aircraft 3", "Aircraft 4"];
for (const u of crew) await tool("set_loadout", { unit: u, loadout: ["camera"] });
mark("loadout_set");
await sleep(6500); // the map's registry poll brings in the roles: SVY tags
mark("roles_shown");
const up = await tool("takeoff", { units: crew, alt: 30 });
mark("takeoff_sent");
await until(async () => (await units()).filter((u) => u.sysid <= 4).every((u) => u.alt_rel_m > 28), 90_000);
await tool("get_order", { order_id: up.order_id, wait_s: 10 });
mark("airborne");
await sleep(1500);

// 2. The pilot draws a zone.
// Clear of the bottom bars: a click on the formation bar is not a corner (the first take
// lost one there and drew a triangle).
const Z = [off(-25, -80), off(-25, 190), off(-92, 190), off(-92, -80)];
await key("z", "KeyZ", "z");
mark("draw_start");
for (const p of Z) { const [x, y] = screen(p); await click(x, y, "left", 650); await sleep(250); }
await sleep(500);
await key("Enter", "Enter", "\r");
await sleep(400);
await type("North Field");
await sleep(400);
await key("Enter", "Enter", "\r");
mark("zone_saved");
await sleep(2500);
const saved = (await (await fetch(`${BASE}/api/zones`)).json()).zones.find((z) => z.name === "North Field");
if (saved?.polygon.length !== 4) { console.error(`zone not drawn right: ${JSON.stringify(saved)}`); chrome.kill(); process.exit(1); }

// 3. Box-select the four surveyors where they hover.
const us = (await units()).filter((u) => u.sysid <= 4).map((u) => screen(u.position));
const xs = us.map((p) => p[0]), ys = us.map((p) => p[1]);
mark("select_start");
await drag(Math.min(...xs) - 45, Math.min(...ys) - 45, Math.max(...xs) + 45, Math.max(...ys) + 45);
mark("selected");
await sleep(1200);

// 4. Hover the zone — the lanes appear — and right-click.
const [cx, cy] = screen(off(-58, 55));
await glide(cx - 60, cy - 10, 700);
mark("preview");
await glide(cx, cy, 900);
await sleep(1800);
const [rx, ry] = cur;
await mouse("mousePressed", rx, ry, "right", 2); await sleep(90); await mouse("mouseReleased", rx, ry, "right", 0);
mark("survey_sent");
await sleep(1500);
if (!(await fetch(`${BASE}/api/fleet`).then((r) => r.json())).surveys?.length) { console.error("the right-click did not start a survey"); chrome.kill(); process.exit(1); }
await glide(1500, 980, 800); // out of the way

// 5. Fly until a third is done, then take one back.
const fleet = async () => (await fetch(`${BASE}/api/fleet`)).json();
if (!(await until(async () => { const s = (await fleet()).surveys?.[0]; return s && s.progress.done >= Math.ceil(s.progress.total / 3); }, 240_000))) {
  console.error("the survey did not reach a third"); chrome.kill(); process.exit(1);
}
mark("third_done");
const rows = await js(`[...document.querySelectorAll('button.row')].slice(0,5).map(b=>{const r=b.getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})`);
await click(rows[3][0], rows[3][1], "left", 700); // Aircraft 4, from the roster
mark("takeback_selected");
await sleep(700);
const [tx, ty] = screen(off(10, 200));
await click(tx, ty, "right", 900);
mark("takeback_sent");
await glide(1500, 980, 800);

// 6. Fly to the end.
let lastSurvey = null;
await until(async () => { const f = await fleet(); if (f.surveys?.[0]) lastSurvey = f.surveys[0]; return f.surveys?.length === 0 && lastSurvey; }, 400_000);
mark("survey_done");
await sleep(3000);

// 7. The agent asks how it went — the real reply.
const order = (await units()).find((u) => u.sysid === 1).order_id;
if (order) await tool("get_order", { order_id: order });
mark("end");
await cdp("Page.stopScreencast");
await sleep(500);
writeFileSync(`${OUT}/marks.json`, JSON.stringify(marks, null, 2));
writeFileSync(`${OUT}/mcp.json`, JSON.stringify(mcpLog, null, 2));
writeFileSync(`${OUT}/survey.json`, JSON.stringify(lastSurvey, null, 2));
console.log(`${frames} frames`);
ws.close(); chrome.kill();
process.exit(0);
