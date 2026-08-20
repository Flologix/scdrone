#!/usr/bin/env node
// A drone that does not exist, for testing the parts that do.
//
// Speaks real MAVLink v2 over UDP — HEARTBEAT, GLOBAL_POSITION_INT and SYS_STATUS, which
// is everything the bridge reads to place a vehicle on the map. Run it from any device
// that can reach this machine and a new aircraft appears, which is the honest way to test
// whether your network path works before a real drone is on the line.
//
//   node scripts/virtual-drone.mjs --sysid 30 --host 192.168.68.77
//   node scripts/virtual-drone.mjs --sysid 31 --pattern circle --radius 80
//   node scripts/virtual-drone.mjs --sysid 32 --lat 51.5 --lng -0.12 --pattern hold
//
// Zero dependencies: node's own dgram, and the MAVLink frame written by hand. That
// matters here — this is the thing you copy onto a phone or a Raspberry Pi, and it should
// not need an install to run.
//
// It does NOT accept commands. Nothing lands it, and a goto will not move it: this tests
// the telemetry path and the network, not the command path.

import dgram from "node:dgram";

// ── args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] != null ? argv[i + 1] : fallback;
};

const SYSID = Number(arg("sysid", 30));
const HOST = arg("host", "127.0.0.1");
const PORT = Number(arg("port", 14550));
const PATTERN = arg("pattern", "circle");           // circle | line | hold
const RADIUS_M = Number(arg("radius", 60));
const SPEED_MPS = Number(arg("speed", 6));
const ALT_M = Number(arg("alt", 30));
const HZ = Number(arg("hz", 5));

// CMAC, matching the SITL default and the seeded geofence home.
let homeLat = Number(arg("lat", -35.363262));
let homeLng = Number(arg("lng", 149.165237));

if (!Number.isInteger(SYSID) || SYSID < 1 || SYSID > 255) {
  console.error("--sysid must be a whole number from 1 to 255");
  process.exit(1);
}

// ── MAVLink v2 framing ──────────────────────────────────────────────────────
// Written out rather than pulled from a library so this file stays copy-and-run.

/** CRC-16/MCRF4XX, the checksum MAVLink uses. */
function crc16(bytes, seed = 0xffff) {
  let crc = seed;
  for (const b of bytes) {
    let t = (b ^ (crc & 0xff)) & 0xff;
    t = (t ^ (t << 4)) & 0xff;
    crc = ((crc >> 8) ^ (t << 8) ^ (t << 3) ^ (t >> 4)) & 0xffff;
  }
  return crc;
}

/** Per-message constant mixed into the checksum, so a mismatched dialect fails loudly. */
const CRC_EXTRA = { 0: 50, 1: 124, 33: 104 };

let seq = 0;
function frame(msgid, payload) {
  const header = Buffer.from([
    payload.length, 0, 0, seq++ & 0xff, SYSID, 1,
    msgid & 0xff, (msgid >> 8) & 0xff, (msgid >> 16) & 0xff,
  ]);
  const body = Buffer.concat([header, payload]);
  const crc = crc16(Buffer.concat([body, Buffer.from([CRC_EXTRA[msgid]])]));
  const tail = Buffer.alloc(2);
  tail.writeUInt16LE(crc, 0);
  return Buffer.concat([Buffer.from([0xfd]), body, tail]);
}

/** HEARTBEAT — what makes the bridge consider this vehicle present. */
function heartbeat() {
  const p = Buffer.alloc(9);
  p.writeUInt32LE(4, 0);   // custom_mode: ArduCopter GUIDED
  p.writeUInt8(2, 4);      // type: quadrotor
  p.writeUInt8(3, 5);      // autopilot: ArduPilot
  p.writeUInt8(0x80 | 0x01, 6); // base_mode: armed + custom mode enabled
  p.writeUInt8(4, 7);      // system_status: ACTIVE
  p.writeUInt8(3, 8);      // mavlink_version
  return frame(0, p);
}

/** GLOBAL_POSITION_INT — the message that actually puts a marker on the map. */
function globalPosition(lat, lng, relAltM, velNorth, velEast, headingDeg, bootMs) {
  const p = Buffer.alloc(28);
  p.writeUInt32LE(bootMs >>> 0, 0);
  p.writeInt32LE(Math.round(lat * 1e7), 4);
  p.writeInt32LE(Math.round(lng * 1e7), 8);
  p.writeInt32LE(Math.round((relAltM + 584) * 1000), 12);  // MSL, mm
  p.writeInt32LE(Math.round(relAltM * 1000), 16);          // above home, mm
  p.writeInt16LE(Math.round(velNorth * 100), 20);          // cm/s
  p.writeInt16LE(Math.round(velEast * 100), 22);
  p.writeInt16LE(0, 24);
  p.writeUInt16LE(Math.round(((headingDeg % 360) + 360) % 360) * 100, 26); // cdeg
  return frame(33, p);
}

/** SYS_STATUS — carries the battery the safety envelope reads. */
function sysStatus(batteryPct) {
  const p = Buffer.alloc(31);
  p.writeUInt32LE(0, 0);
  p.writeUInt32LE(0, 4);
  p.writeUInt32LE(0, 8);
  p.writeUInt16LE(250, 12);                       // load, 25%
  p.writeUInt16LE(12600, 14);                     // 12.6 V
  p.writeInt16LE(-1, 16);
  p.writeUInt16LE(0, 18);
  p.writeUInt16LE(0, 20);
  p.writeUInt16LE(0, 22);
  p.writeUInt16LE(0, 24);
  p.writeUInt16LE(0, 26);
  p.writeUInt16LE(0, 28);
  p.writeInt8(Math.max(0, Math.min(100, Math.round(batteryPct))), 30);
  return frame(1, p);
}

// ── flight ──────────────────────────────────────────────────────────────────
const M_PER_DEG_LAT = 111_320;
const mPerDegLng = M_PER_DEG_LAT * Math.cos((homeLat * Math.PI) / 180);

const sock = dgram.createSocket("udp4");
const started = Date.now();
let battery = 100;

function positionAt(tSec) {
  if (PATTERN === "hold") {
    return { dN: 0, dE: 0, vN: 0, vE: 0, hdg: 0 };
  }
  if (PATTERN === "line") {
    // Out and back, so it never wanders off the map.
    const period = (4 * RADIUS_M) / SPEED_MPS;
    const phase = (tSec % period) / period;
    const out = phase < 0.5 ? phase * 2 : (1 - phase) * 2;
    return { dN: out * RADIUS_M, dE: 0, vN: phase < 0.5 ? SPEED_MPS : -SPEED_MPS, vE: 0, hdg: phase < 0.5 ? 0 : 180 };
  }
  // circle
  const omega = SPEED_MPS / RADIUS_M;              // rad/s
  const a = omega * tSec;
  return {
    dN: RADIUS_M * Math.cos(a),
    dE: RADIUS_M * Math.sin(a),
    vN: -SPEED_MPS * Math.sin(a),
    vE: SPEED_MPS * Math.cos(a),
    hdg: ((a * 180) / Math.PI + 90) % 360,
  };
}

console.log(`virtual drone sysid ${SYSID} → ${HOST}:${PORT}`);
console.log(`  pattern ${PATTERN}, ${ALT_M} m, home ${homeLat.toFixed(6)}, ${homeLng.toFixed(6)}`);
console.log(`  add a unit with sysid ${SYSID} at /fleet, or it will not appear on the map`);

let ticks = 0;
const timer = setInterval(() => {
  const tSec = (Date.now() - started) / 1000;
  const { dN, dE, vN, vE, hdg } = positionAt(tSec);
  const lat = homeLat + dN / M_PER_DEG_LAT;
  const lng = homeLng + dE / mPerDegLng;

  // Drain slowly, so the battery limits can be exercised without waiting for a real pack.
  battery = Math.max(0, 100 - tSec / 12);

  const bootMs = Date.now() - started;
  for (const buf of [heartbeat(), globalPosition(lat, lng, ALT_M, vN, vE, hdg, bootMs), sysStatus(battery)]) {
    sock.send(buf, PORT, HOST, (err) => {
      if (err) console.error("send failed:", err.message);
    });
  }

  if (++ticks % (HZ * 10) === 0) {
    console.log(`  ${Math.round(tSec)}s · ${lat.toFixed(6)}, ${lng.toFixed(6)} · battery ${battery.toFixed(0)}%`);
  }
}, Math.max(50, Math.round(1000 / HZ)));

const stop = () => {
  clearInterval(timer);
  sock.close();
  console.log("\nvirtual drone stopped");
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
