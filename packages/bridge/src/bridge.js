/**
 * MAVLink ↔ MQTT bridge. Ported near-verbatim from FLAI_GCS_Version.
 *
 * The timing constants and command sequences in this file are empirically derived from
 * real ArduPilot behaviour — Copter rejecting DO_REPOSITION, position-target repeat
 * bursts, mode-settling delays, arm-wait races, takeoff cooldowns. They are not style.
 * Do not tune or simplify them without SITL evidence.
 *
 * so the Map page can show the copter (same JSON shape as mqtt-sim-unified).
 *
 * Prereqs:
 *   - Broker with WebSocket for the browser (e.g. EMQX ws on 8083) AND TCP for this script (1883).
 *   - Map: connect MQTT in the UI, topic filter must include your publish topic (e.g. telemetry/drone/#).
 *   - "MQTT drives map position" enabled (default).
 *
 * Env:
 *   MQTT_BROKER_URL=mqtt://127.0.0.1:1883
 *   MAVLINK_UDP_HOST=0.0.0.0
 *   MAVLINK_UDP_PORT=14550
 *     (only one process may bind a UDP port; stop `npm run mavlink-sitl` or use another port, e.g.
 *      MAVProxy: --out udp:127.0.0.1:14551 and MAVLINK_UDP_PORT=14551)
 *   Serial (LoRa transparent bridge, USB MAVLink radio, etc. — same JSON/MQTT output as UDP):
 *     MAVLINK_SERIAL_PORT=/dev/ttyUSB0
 *     MAVLINK_SERIAL_BAUD=115200   (default 57600 if unset)
 *     Or: npm run mavlink-mqtt-bridge -- --serial /dev/ttyUSB0 --baud 115200
 *     Requires: npm install serialport (in frontend/)
 *   MAVLINK_MQTT_TOPIC_PREFIX=telemetry/drone   (optional; default from MAVLINK_MQTT_TOPIC by stripping last segment, else telemetry/drone)
 *   Publishes one topic per vehicle: telemetry/drone/1, telemetry/drone/2, … (MAVLink system id). Map filter: telemetry/drone/#
 *   MAVLINK_MQTT_VEHICLE_ID=sitl-copter         (base name; JSON vehicle_id becomes sitl-copter-1, sitl-copter-2, …)
 *   MAVLINK_MQTT_MIN_MS=250                   (min interval between publishes)
 *   MAVLINK_MQTT_DEBUG=1
 *   MAVLINK_LOG_MQTT_INBOUND=1                (log every command received from the broker: timestamp + topic + payload)
 *   MAVLINK_TRACE=1                           (debugging: timestamped log of every inbound command AND every MAVLink frame
 *                                              sent to a vehicle — ARM / DO_SET_MODE / NAV_TAKEOFF / PARAM_SET / SET_POSITION …
 *                                              so you can see exactly which commands fire, in what order, and at what time.
 *                                              Off by default. The one-line goto/arm/mode/takeoff summary lines are always
 *                                              timestamped regardless.)
 *
 * Map → SITL (same MQTT goto topics as mqtt-sim-unified / Next.js):
 *   In .env.local set MQTT_COMMAND_BROKER_URL=mqtt://127.0.0.1:1883 (Next.js publishes here when you drag devices / commands).
 *   Multi-SITL (sim_vehicle --count N): each vehicle uses gcs/commands/drone/<sysid>/goto (sysid 1,2,3…). Legacy segment `sitl` → sys 1.
 *   AIoT device mqtt_topic should match that vehicle, e.g. telemetry/drone/2 (auto-register creates these from MQTT).
 *   Goto: DO_SET_MODE (GUIDED) + optional PARAM_SET speed param (WPNAV_SPEED/WP_SPEED/TRIM_ARSPD_CM per MAV_TYPE) and DO_CHANGE_SPEED (m/s, ground, copter/plane only) when JSON includes ground_speed_m_s (m/s) + SET_POSITION_TARGET_GLOBAL_INT (Copter rejects DO_REPOSITION).
 *   Flight mode: .../drone/<segment>/mode JSON { "mode": "RTL" } or { "custom_mode": 6 } → DO_SET_MODE (CUSTOM_MODE_ENABLED).
 *   Takeoff: .../drone/<segment>/takeoff JSON { "alt_msl": 584 } or { "alt_rel_m": 10 } → GUIDED + NAV_TAKEOFF (param7 = m above home).
 *   Manual pilot: .../drone/<segment>/manual_override JSON { "enabled": true|false } → ALT_HOLD + RC_CHANNELS_OVERRIDE; disabled → release RC, LOITER then LAND if airborne.
 *   RC stream: .../drone/<segment>/rc JSON { "roll","pitch","throttle","yaw": −1000…1000 } (while override on). Goto commands are ignored while override is active.
 *   Goto JSON { "skip_embedded_takeoff": true } skips built-in NAV_TAKEOFF when still low (use after explicit takeoff).
 *   MAVLINK_GCS_COMMANDS=0                      (set to disable MQTT→MAVLink goto handling)
 *   MQTT_COMMAND_TOPIC_PREFIX=gcs/commands    (must match Next.js)
 *   MAVLINK_ARDUPILOT_GUIDED_MODE=4          (ArduPilot Copter GUIDED custom mode)
 *   MAVLINK_LOG_COMMAND_ACK=1               (log COMMAND_ACK: arm, mode, DO_REPOSITION, etc.)
 *   MAVLINK_GOTO_AUTO_ARM=1                 (before each goto: arm only if HEARTBEAT shows disarmed — avoids double-ARM after UI arm)
 *   MAVLINK_GOTO_ARM_FORCE=1                (with AUTO_ARM: use force 21196 so prearm checks are overridden)
 *   MAVLINK_GUIDED_MIN_REL_ALT_M=3          (GLOBAL_RELATIVE_ALT_INT: min altitude AGL m; 0 = disable clamp)
 *                                         Copter often will not take off / fly horizontally when rel alt is 0 on the ground.
 *   MAVLINK_POST_MODE_DELAY_MS=350          (wait after DO_SET_MODE before SET_POSITION_TARGET — avoids target while not yet Guided)
 *   MAVLINK_GOTO_POSITION_REPEATS=3         (send SET_POSITION_TARGET this many times; Copter often needs a short burst)
 *   MAVLINK_GOTO_POSITION_REPEAT_MS=200     (gap between repeats; 0 = back-to-back)
 *   MAVLINK_GOTO_TAKEOFF_WHEN_REL_BELOW_M=0  (set 0 to disable; default 2.5: if rel AHL ≤ this, NAV_TAKEOFF first, then SET_POSITION)
 *   MAVLINK_GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M=1  (if rel AHL > this m, skip embedded NAV_TAKEOFF — already flying / low hover; set 0 to use only the threshold below)
 *   MAVLINK_GOTO_TAKEOFF_ALT_M=10           (floor m AHL when goto has no usable altitude / Z_IGNORE)
 *   MAVLINK_GOTO_POST_TAKEOFF_MS=2500       (wait after NAV_TAKEOFF before position targets)
 *   MAVLINK_TAKEOFF_ARM_WAIT_MS=5000        (wait for HEARTBEAT armed before NAV_TAKEOFF — avoids FAILED when FC lags after ARM)
 *   MAVLINK_TAKEOFF_GUIDED_WAIT_MS=4000     (after DO_SET_MODE GUIDED, wait for HEARTBEAT custom_mode before NAV_TAKEOFF)
 *
 * Note: ArduCopter rejects MAV_CMD_DO_REPOSITION — this bridge sends SET_POSITION_TARGET_GLOBAL_INT only.
 * If MAVProxy prints "DO_REPOSITION: UNSUPPORTED", another GCS/link is sending cmd 192, not this script.
 *
 * Run from frontend/:
 *   npm run mavlink-mqtt-bridge
 */

const path = require("path");
try {
  require("dotenv").config({ path: path.join(__dirname, "../.env.local") });
  require("dotenv").config({ path: path.join(__dirname, "../.env") });
} catch (_) {}

const mqtt = require("mqtt");
const { createSocket } = require("dgram");
const { PassThrough } = require("stream");
const {
  MavLinkPacketSplitter,
  MavLinkPacketParser,
  minimal,
  common,
  ardupilotmega,
} = require("node-mavlink");
const { sendMavlinkV2Outbound: _sendMavlinkV2Outbound } = require("./mavlink-sitl-telemetry.js");

const UINT16_MAX = 65535;

/** Local clock as HH:MM:SS.mmm — used to timestamp command logs so clicks can be correlated with vehicle commands. */
function bts() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

/** MAVLINK_TRACE=1 → log every inbound command and every MAVLink frame sent to a vehicle (timestamped). Off by default. */
const TRACE = process.env.MAVLINK_TRACE === "1";

/** Compact one-line dump of a MAVLink message's own fields, for trace logs. Caps length so a log line stays readable. */
function traceMsgFields(msg) {
  try {
    const out = {};
    for (const k of Object.keys(msg)) {
      const v = msg[k];
      if (typeof v === "function" || v === undefined) continue;
      out[k] = typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v;
    }
    const s = JSON.stringify(out);
    return s.length > 400 ? s.slice(0, 400) + "…" : s;
  } catch {
    return "";
  }
}

/**
 * Wrapper around the imported sender: when MAVLINK_TRACE=1, prints `[ts] [bridge] → MAVLink <MsgName> {fields}` for
 * every frame sent to a vehicle. All call sites already `await` this, so returning the underlying promise is transparent.
 */
function sendMavlinkV2Outbound(transport, remote, msg) {
  if (TRACE) {
    const name = (msg && msg.constructor && msg.constructor.name) || "MAVLinkMessage";
    console.log(`[${bts()}] [mavlink-mqtt-bridge] → MAVLink ${name} ${traceMsgFields(msg)}`);
  }
  return _sendMavlinkV2Outbound(transport, remote, msg);
}

function parseBridgeCli() {
  const argv = process.argv.slice(2);
  let serialPath = (process.env.MAVLINK_SERIAL_PORT || "").trim();
  let baud = Number(process.env.MAVLINK_SERIAL_BAUD);
  if (!Number.isFinite(baud) || baud < 1) baud = 115200;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--serial" && argv[i + 1]) {
      serialPath = String(argv[++i]).trim();
    } else if (a === "--baud" && argv[i + 1]) {
      const b = Number(argv[++i]);
      if (Number.isFinite(b) && b > 0) baud = b;
    } else if (a === "--help" || a === "-h") {
      console.log(`
MAVLink → MQTT bridge

  UDP (default): MAVLINK_UDP_HOST / MAVLINK_UDP_PORT

  Serial (e.g. Heltec LoRa USB bridge at the desktop):
    --serial /dev/ttyUSB0 --baud 115200
    Or env: MAVLINK_SERIAL_PORT MAVLINK_SERIAL_BAUD
    Install: npm install serialport  (from frontend/)

  MQTT + map: same as UDP — filter telemetry/drone/# etc.
`);
      process.exit(0);
    }
  }
  return { serialPath, baud, useSerial: Boolean(serialPath) };
}

const BRIDGE_CLI = parseBridgeCli();

/**
 * @typedef {Object} BridgeLinkCtx
 * @property {import('dgram').Socket | import('stream').Duplex} transport  UDP socket or serial port stream
 * @property {() => { address: string, port: number } | null} getRemote
 * @property {number} targetSys
 * @property {number} targetComp
 * @property {number | null} lastAltM
 * @property {number | null} lastRelativeAltM  GLOBAL_POSITION_INT relative_alt (m)
 * @property {number | null} homeAltMsl  HOME_POSITION altitude MSL (m)
 * @property {boolean} heartbeatSeen
 * @property {number} apCustomMode  HEARTBEAT custom_mode (ArduCopter flight mode number)
 * @property {boolean} armed  From HEARTBEAT base_mode SAFETY_ARMED; updated after arm/disarm commands
 * @property {number} mavType  MAV_TYPE from HEARTBEAT; 0 = unknown → vehicleClassFromMavType defaults to multicopter
 */

const REGISTRY = {
  ...minimal.REGISTRY,
  ...common.REGISTRY,
  ...ardupilotmega.REGISTRY,
};

const MQTT_URL = process.env.MQTT_BROKER_URL || process.env.MQTT_URL || "mqtt://127.0.0.1:1884";
const UDP_HOST = process.env.MAVLINK_UDP_HOST || "0.0.0.0";
const UDP_PORT = Number(process.env.MAVLINK_UDP_PORT) || 14550;
/** Publish to `${prefix}/${sysid}` (e.g. telemetry/drone/1). Override with MAVLINK_MQTT_TOPIC_PREFIX, or derived from MAVLINK_MQTT_TOPIC by stripping the last path segment. */
function telemetryTopicPrefix() {
  const p = process.env.MAVLINK_MQTT_TOPIC_PREFIX?.trim();
  if (p) return p.replace(/\/$/, "");
  const full = process.env.MAVLINK_MQTT_TOPIC?.trim();
  if (full && full.includes("/")) {
    const i = full.lastIndexOf("/");
    const pre = full.slice(0, i);
    return pre || "telemetry/drone";
  }
  return "telemetry/drone";
}
const TELEM_PREFIX = telemetryTopicPrefix();
const VEHICLE_ID_BASE =
  (process.env.MAVLINK_MQTT_VEHICLE_ID && process.env.MAVLINK_MQTT_VEHICLE_ID.trim()) || "sitl-copter";
const MIN_MS = Math.max(50, Number(process.env.MAVLINK_MQTT_MIN_MS) || 250);
const DEBUG = process.env.MAVLINK_MQTT_DEBUG === "1";

// Optional in-process DB writer: keeps devices.last_seen_at / status / metadata
// fresh in the packaged AppImage, where no standalone subscriber runs. Falls
// back to the embedded Postgres if DATABASE_URL isn't set. Lazy — the pool is
// only opened if `pg` is installed AND a connection works; failures degrade to
// no-op so MQTT publish never depends on DB health.
const DB_URL =
  process.env.DATABASE_URL ||
  process.env.FLAI_DATABASE_URL ||
  `postgresql://flai:flai@127.0.0.1:${process.env.FLAI_PG_PORT || 55432}/flai_sglang`;
const DB_WRITES_ENABLED = process.env.MAVLINK_BRIDGE_DB_WRITES !== "0";
let _deviceStore = null;
let _deviceStorePromise = null;
function getDeviceStore() {
  if (!DB_WRITES_ENABLED) return null;
  if (_deviceStore) return _deviceStore;
  if (_deviceStorePromise) return _deviceStorePromise;
  _deviceStorePromise = (async () => {
    try {
      const { Pool } = require("pg");
      const { createDeviceStore } = require("./lib/device-store");
      const pool = new Pool({ connectionString: DB_URL });
      const store = createDeviceStore({
        pool,
        topicPrefix: TELEM_PREFIX,
        autoRegister: process.env.FLAI_AUTO_REGISTER !== "0",
        log: (msg) => console.log(`[mavlink-mqtt-bridge:db] ${msg}`),
      });
      await store.loadExistingTopics();
      console.log(`[mavlink-mqtt-bridge] DB writes ON (${DB_URL.replace(/:[^:@]+@/, ":***@")})`);
      _deviceStore = store;
      return store;
    } catch (err) {
      console.warn(`[mavlink-mqtt-bridge] DB writes OFF: ${err.message || err}`);
      _deviceStore = null;
      return null;
    }
  })();
  return _deviceStorePromise;
}
/** Fire-and-forget telemetry → DB update. Never throws. */
/** scdrone: the bridge is a pure protocol translator. Persistence belongs to
 *  @scdrone/runtime, which subscribes to the same telemetry topics. */
function dbWriteTelemetry(topic, payload) {
  // intentionally empty
}
const LOG_COMMAND_ACK = process.env.MAVLINK_LOG_COMMAND_ACK === "1";
const GOTO_AUTO_ARM =
  process.env.MAVLINK_GOTO_AUTO_ARM === "1" || process.env.MAVLINK_GOTO_AUTO_ARM === "true";
const GOTO_ARM_FORCE = process.env.MAVLINK_GOTO_ARM_FORCE === "1" || process.env.MAVLINK_GOTO_ARM_FORCE === "true";
const GUIDED_MIN_REL_ALT_M = (() => {
  const s = process.env.MAVLINK_GUIDED_MIN_REL_ALT_M;
  if (s === undefined || s === "") return 3;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : 3;
})();
const GCS_COMMANDS_ENABLED = process.env.MAVLINK_GCS_COMMANDS !== "0" && process.env.MAVLINK_GCS_COMMANDS !== "false";
const COMMAND_PREFIX = (process.env.MQTT_COMMAND_TOPIC_PREFIX?.trim() || "gcs/commands").replace(/\/$/, "");
const ARDUPILOT_GUIDED_MODE = Number(process.env.MAVLINK_ARDUPILOT_GUIDED_MODE) || 4;
/** ArduPilot GUIDED custom_mode for Rover & Plane (Copter GUIDED is 4 — see ARDUPILOT_GUIDED_MODE). */
const ARDUPILOT_GUIDED_MODE_ROVER_PLANE = Number(process.env.MAVLINK_ARDUPILOT_GUIDED_MODE_ROVER_PLANE) || 15;
const POST_MODE_DELAY_MS = (() => {
  const n = Number(process.env.MAVLINK_POST_MODE_DELAY_MS);
  if (!Number.isFinite(n) || n < 0) return 350;
  return Math.min(5000, n);
})();
const GOTO_POS_REPEATS = (() => {
  const n = Number(process.env.MAVLINK_GOTO_POSITION_REPEATS);
  if (!Number.isFinite(n) || n < 1) return 3;
  return Math.min(20, Math.floor(n));
})();
const GOTO_POS_REPEAT_MS = (() => {
  const n = Number(process.env.MAVLINK_GOTO_POSITION_REPEAT_MS);
  if (!Number.isFinite(n) || n < 0) return 200;
  return Math.min(2000, n);
})();
/**
 * If > 0 and vehicle is at or below this AHL (m), send MAV_CMD_NAV_TAKEOFF to the goto target altitude, then SET_POSITION.
 * Default 2.5m (unset env). Set MAVLINK_GOTO_TAKEOFF_WHEN_REL_BELOW_M=0 to skip takeoff and only send position targets.
 */
const GOTO_TAKEOFF_REL_BELOW_M = (() => {
  const s = process.env.MAVLINK_GOTO_TAKEOFF_WHEN_REL_BELOW_M;
  if (s === "0" || s === "false") return 0;
  const n = Number(s);
  if (s === undefined || (typeof s === "string" && s.trim() === "")) return 2.5;
  if (!Number.isFinite(n) || n <= 0) return 2.5;
  return Math.min(50, n);
})();
/** If GLOBAL_POSITION_INT relative alt (m) is above this, do not send embedded NAV_TAKEOFF (copter already airborne). Default 1 m. Set 0 to disable. */
const GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M = (() => {
  const s = process.env.MAVLINK_GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M;
  if (s === "0" || s === "false") return null;
  const n = Number(s === undefined || (typeof s === "string" && s.trim() === "") ? 1 : s);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(50, n);
})();
const GOTO_TAKEOFF_ALT_M = (() => {
  const n = Number(process.env.MAVLINK_GOTO_TAKEOFF_ALT_M);
  if (!Number.isFinite(n) || n < 1) return 10;
  return Math.min(120, n);
})();
const GOTO_POST_TAKEOFF_MS = (() => {
  const n = Number(process.env.MAVLINK_GOTO_POST_TAKEOFF_MS);
  if (!Number.isFinite(n) || n < 0) return 2500;
  return Math.min(60000, n);
})();
/** Min ms between embedded NAV_TAKEOFF attempts per vehicle (stops COMMAND_ACK FAILED spam from rapid goto publishes). 0 = off. */
const GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS = (() => {
  const s = process.env.MAVLINK_GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS;
  if (s === "0" || s === "false") return 0;
  const n = Number(s === undefined || (typeof s === "string" && s.trim() === "") ? 12000 : s);
  if (!Number.isFinite(n) || n <= 0) return 12000;
  return Math.min(120000, Math.floor(n));
})();
/** Wait for SAFETY_ARMED on HEARTBEAT before NAV_TAKEOFF (launch-sequence arms then takeoff ~500ms later; FC often still disarmed). */
const TAKEOFF_ARM_WAIT_MS = (() => {
  const n = Number(process.env.MAVLINK_TAKEOFF_ARM_WAIT_MS);
  if (!Number.isFinite(n) || n < 0) return 5000;
  return Math.min(30000, Math.floor(n));
})();
const TAKEOFF_GUIDED_WAIT_MS = (() => {
  const n = Number(process.env.MAVLINK_TAKEOFF_GUIDED_WAIT_MS);
  if (!Number.isFinite(n) || n < 0) return 4000;
  return Math.min(15000, Math.floor(n));
})();

function telemetryTopicForSysid(sysid) {
  return `${TELEM_PREFIX}/${sysid}`;
}

/**
 * scdrone: a discrete vehicle event (ack, status text) on `<telemetry>/<sysid>/<kind>`.
 * A sub-topic rather than a field on the position stream: position is rate-limited and
 * latest-wins, and an ack dropped by either would be gone.
 */
function publishVehicleEvent(mq, sysid, kind, body) {
  const topic = `${telemetryTopicForSysid(sysid)}/${kind}`;
  mq.publish(topic, JSON.stringify({ ...body, at: Date.now() }), { qos: 1 }, (err) => {
    if (err) console.error(`[mavlink-mqtt-bridge] ${kind} publish failed:`, err.message || err);
  });
}

/**
 * Per-vehicle broadcast id used as `vehicle_id` in the telemetry JSON
 * (also drives `update.droneId` in the browser, which the AIOT page renders
 * as the live-device tile label). When the MAV_TYPE has been received from
 * HEARTBEAT we encode it as the prefix (sitl-rover-11, sitl-multicopter-1)
 * so AIOT, DB auto-register, and the swarm roster all agree on the name.
 * Falls back to MAVLINK_MQTT_VEHICLE_ID (default "sitl-copter") when class
 * is still unknown — preserves legacy behavior + the env override knob.
 */
function vehicleIdForSysid(sysid, vehicleClass) {
  if (vehicleClass && vehicleClass !== "multicopter") return `sitl-${vehicleClass}-${sysid}`;
  if (vehicleClass === "multicopter") return `sitl-multicopter-${sysid}`;
  return `${VEHICLE_ID_BASE}-${sysid}`;
}

/**
 * PARAM_VALUE ack-gate.
 *
 * After PARAM_SET we used to sleep a flat 120ms before SET_POSITION_TARGET, which is fine on
 * SITL but races with the FC under WiFi jitter — the speed cmd may not be committed when the
 * position target lands, and the leg flies at the previous WPNAV_SPEED.
 *
 * waitForParamAck(sysid, paramId, timeoutMs) registers a single-shot listener that resolves
 * when the FC echoes a PARAM_VALUE for that paramId, or after the timeout. Strict improvement
 * over the open-loop delay in both directions:
 *   - SITL / good link: resolves in ~5–20 ms instead of waiting the full 120 ms
 *   - lossy link: bounded by timeoutMs; caller still has the old fallback delay if it wants
 *
 * Default timeout: 200ms (env: MAVLINK_PARAM_ACK_TIMEOUT_MS). Set to 0 to disable entirely.
 */
const PARAM_ACK_TIMEOUT_MS = (() => {
  const s = process.env.MAVLINK_PARAM_ACK_TIMEOUT_MS;
  if (s === "0" || s === "false") return 0;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return 200;
  return Math.min(2000, Math.floor(n));
})();
const pendingParamAcks = new Map();
function waitForParamAck(sysid, paramId, timeoutMs) {
  if (!timeoutMs || timeoutMs <= 0) return Promise.resolve(false);
  const key = `${sysid}:${paramId}`;
  const existing = pendingParamAcks.get(key);
  if (existing) {
    clearTimeout(existing.timer);
    existing.resolve(false);
    pendingParamAcks.delete(key);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingParamAcks.delete(key);
      resolve(false);
    }, timeoutMs);
    pendingParamAcks.set(key, { resolve, timer });
  });
}
function deliverParamAck(sysid, paramId) {
  const key = `${sysid}:${paramId}`;
  const pending = pendingParamAcks.get(key);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingParamAcks.delete(key);
  pending.resolve(true);
}

/** Map MQTT command segment → MAVLink system id (1–255). Non-numeric "sitl" → 1 for legacy configs. */
function segmentToSysid(segment) {
  const n = parseInt(String(segment), 10);
  if (Number.isFinite(n) && n > 0 && n < 256) return n;
  const s = String(segment).toLowerCase();
  if (s === "sitl" || s === "sitl-copter" || s === "default") return 1;
  return null;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Map MAV_TYPE integer (from HEARTBEAT) to a broad vehicle class used for
 * selecting the correct speed parameter name.
 * @param {number} mavType  MAV_TYPE integer (0 = unknown/unset → multicopter default)
 * @returns {"multicopter" | "fixed_wing" | "rover"}
 */
function vehicleClassFromMavType(mavType) {
  // MAV_TYPE values from mavlink common spec
  const QUAD = 2, COAXIAL = 3, HELI = 4, HEX = 13, OCTO = 14, TRICOPTER = 15;
  const FIXED_WING = 1;
  const VTOL_START = 19, VTOL_END = 25;
  const GROUND = 10, SURFACE_BOAT = 11, SUBMARINE = 12;

  if (mavType === QUAD || mavType === HEX || mavType === OCTO || mavType === TRICOPTER || mavType === HELI || mavType === COAXIAL) {
    return "multicopter";
  }
  if (mavType === FIXED_WING) return "fixed_wing";
  if (mavType >= VTOL_START && mavType <= VTOL_END) return "fixed_wing"; // VTOL uses plane-style cruise speed
  if (mavType === GROUND || mavType === SURFACE_BOAT || mavType === SUBMARINE) return "rover";
  return "multicopter"; // sensible default when MAV_TYPE is unknown
}

/**
 * GUIDED custom_mode for a specific vehicle. ArduCopter GUIDED is 4; ArduRover and
 * ArduPlane GUIDED is 15. The bridge serves a mixed fleet on one link, so GUIDED must
 * be resolved per vehicle from its HEARTBEAT MAV_TYPE — sending the copter value (4)
 * to a rover puts it in HOLD (Rover mode 4 = HOLD), after which the rover ignores
 * every position target and never moves.
 * @param {{ mavType?: number }} ctx
 */
function guidedModeForCtx(ctx) {
  const cls = vehicleClassFromMavType(ctx && ctx.mavType != null ? ctx.mavType : 0);
  return cls === "multicopter" ? ARDUPILOT_GUIDED_MODE : ARDUPILOT_GUIDED_MODE_ROVER_PLANE;
}

/** ArduCopter custom_mode (subset; matches frontend GCS list). */
const COPTER_MODES = {
  STABILIZE: 0,
  ALT_HOLD: 2,
  AUTO: 3,
  GUIDED: 4,
  LOITER: 5,
  RTL: 6,
  LAND: 9,
  POSHOLD: 16,
  /** scdrone: halt is BRAKE. Missing from the FLAI table, so every halt was dropped as
   *  "unknown mode" — the aircraft kept flying and nothing upstream knew. */
  BRAKE: 17,
};

/** Reverse lookup: custom_mode number → ArduCopter mode name. Used by telemetry publish. */
const COPTER_MODE_NAMES = Object.fromEntries(
  Object.entries(COPTER_MODES).map(([k, v]) => [v, k])
);

/*
 * scdrone, telemetry path only: mode names for the other vehicle types. Copter numbers
 * mean different modes on Plane and Rover — 17 is BRAKE on a copter and QSTABILIZE on a
 * quadplane — so a mode number is named by the vehicle's own table. Commands still go
 * through COPTER_MODES; scdrone sends rovers and planes numeric custom_modes.
 */
const PLANE_MODE_NAMES = {
  0: "MANUAL", 1: "CIRCLE", 2: "STABILIZE", 3: "TRAINING", 4: "ACRO", 5: "FBWA", 6: "FBWB",
  7: "CRUISE", 8: "AUTOTUNE", 10: "AUTO", 11: "RTL", 12: "LOITER", 13: "TAKEOFF", 14: "AVOID_ADSB",
  15: "GUIDED", 17: "QSTABILIZE", 18: "QHOVER", 19: "QLOITER", 20: "QLAND", 21: "QRTL",
  22: "QAUTOTUNE", 23: "QACRO", 24: "THERMAL", 25: "LOITER_ALT_QLAND",
};
const ROVER_MODE_NAMES = {
  0: "MANUAL", 1: "ACRO", 3: "STEERING", 4: "HOLD", 5: "LOITER", 6: "FOLLOW", 7: "SIMPLE",
  8: "DOCK", 9: "CIRCLE", 10: "AUTO", 11: "RTL", 12: "SMART_RTL", 15: "GUIDED",
};
function modeNameFor(mavType, customMode) {
  const cls = vehicleClassFromMavType(mavType ?? 0);
  const table = cls === "fixed_wing" ? PLANE_MODE_NAMES : cls === "rover" ? ROVER_MODE_NAMES : COPTER_MODE_NAMES;
  return table[customMode];
}

/**
 * @param {Record<string, unknown>} o
 * @returns {number | null}
 */
function resolveCopterCustomMode(o) {
  const cm = o.custom_mode ?? o.customMode;
  if (typeof cm === "number" && Number.isFinite(cm)) return Math.trunc(cm);
  const raw = o.mode ?? o.flight_mode ?? o.name;
  if (raw == null) return null;
  const key = String(raw).trim().toUpperCase().replace(/-/g, "_");
  return Object.prototype.hasOwnProperty.call(COPTER_MODES, key) ? COPTER_MODES[key] : null;
}

/** @type {Promise<{ transport: import("dgram").Socket | import("stream").Duplex; getRemote: () => { address: string; port: number } | null }> | null} */
let linkSessionPromise = null;
/** @type {{ transport: import("dgram").Socket | import("stream").Duplex; getRemote: () => { address: string; port: number } | null } | null} */
let linkApi = null;
/** @type {import('mqtt').MqttClient | null} */
let mqttClient = null;

/** Set by startUdp / startSerial once their transport is ready. Used by the
 * SIGTERM/SIGINT handler to close cleanly before exit. */
let currentTransport = null; // { close: () => Promise<void> }

/** @type {Map<number, object>} */
const vehicleBySys = new Map();

function createVehicleState() {
  return {
    targetComp: 1,
    heartbeatSeen: false,
    firstHeartbeatLogged: false,
    lastAltM: null,
    lastRelativeAltM: null,
    homeAltMsl: null,
    apCustomMode: 0,
    armed: false,
    mavType: 0, // MAV_TYPE from HEARTBEAT; 0 = unknown → defaults to multicopter
    lastPos: null,
    lastSpeed: null,
    lastHeadingDeg: null,
    lastBatPct: null,
    lastEkfFlags: null,
    lastEkfOk: null,
    lastPublish: 0,
    /** Suppress repeated embedded NAV_TAKEOFF when many gotos arrive while still on deck (map animation / MQTT flood). */
    lastEmbeddedTakeoffMs: 0,
    /** Human joystick pilot via MQTT → RC_CHANNELS_OVERRIDE */
    manualOverride: false,
    lastRc: { roll: 0, pitch: 0, throttle: 0, yaw: 0 },
    /** @type {ReturnType<typeof setInterval> | null} */
    rcHoldTimer: null,
  };
}

function ensureVehicle(sysid) {
  if (!vehicleBySys.has(sysid)) vehicleBySys.set(sysid, createVehicleState());
  return vehicleBySys.get(sysid);
}

/**
 * Command handlers expect ctx.* fields; values track this MAVLink system only.
 * @param {number} sysid
 */
function buildCommandCtx(sysid) {
  if (!linkApi) return null;
  const v = vehicleBySys.get(sysid);
  if (!v || !v.heartbeatSeen) return null;
  return {
    transport: linkApi.transport,
    getRemote: linkApi.getRemote,
    targetSys: sysid,
    targetComponent: v.targetComp,
    get lastAltM() {
      return v.lastAltM;
    },
    get lastRelativeAltM() {
      return v.lastRelativeAltM;
    },
    get homeAltMsl() {
      return v.homeAltMsl;
    },
    get heartbeatSeen() {
      return v.heartbeatSeen;
    },
    get apCustomMode() {
      return v.apCustomMode;
    },
    set apCustomMode(x) {
      v.apCustomMode = x;
    },
    get armed() {
      return v.armed;
    },
    set armed(x) {
      v.armed = x;
    },
    get mavType() {
      return v.mavType ?? 0;
    },
  };
}

function mavCmdLabel(cmd) {
  for (const name of Object.keys(common.MavCmd)) {
    if (common.MavCmd[name] === cmd) return name;
  }
  return `CMD_${cmd}`;
}

function mavResultLabel(res) {
  for (const name of Object.keys(common.MavResult)) {
    if (common.MavResult[name] === res) return name;
  }
  return `result_${res}`;
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * @param {BridgeLinkCtx} ctx
 * @param {number} customMode
 */
async function sendCopterMode(ctx, customMode) {
  const remote = ctx.getRemote();
  if (!remote) return;
  const modeCmd = new common.DoSetModeCommand(ctx.targetSys, ctx.targetComponent);
  modeCmd.mode = minimal.MavModeFlag.CUSTOM_MODE_ENABLED;
  modeCmd.customMode = customMode;
  modeCmd.customSubmode = 0;
  modeCmd.confirmation = 0;
  await sendMavlinkV2Outbound(ctx.transport, remote, modeCmd);
  ctx.apCustomMode = customMode;
}

/**
 * @param {BridgeLinkCtx} ctx
 */
async function sendRcRelease(ctx) {
  const remote = ctx.getRemote();
  if (!remote) return;
  const msg = new common.RcChannelsOverride();
  msg.targetSystem = ctx.targetSys;
  msg.targetComponent = ctx.targetComponent;
  for (let c = 1; c <= 18; c++) {
    msg[`chan${c}Raw`] = UINT16_MAX;
  }
  await sendMavlinkV2Outbound(ctx.transport, remote, msg);
}

/**
 * @param {number} sysid
 */
function stopRcHoldTimer(sysid) {
  const v = ensureVehicle(sysid);
  if (v.rcHoldTimer) {
    clearInterval(v.rcHoldTimer);
    v.rcHoldTimer = null;
  }
}

/**
 * @param {number} sysid
 */
function startRcHoldTimer(sysid) {
  const v = ensureVehicle(sysid);
  stopRcHoldTimer(sysid);
  v.rcHoldTimer = setInterval(() => {
    const vv = vehicleBySys.get(sysid);
    if (!vv || !vv.manualOverride) return;
    sendRcOverrideFrame(sysid).catch((e) => console.error("[mavlink-mqtt-bridge] rc tick:", e.message || e));
  }, 40);
}

/**
 * Map −1000…1000 to PWM; throttle uses full 1000–2000 range.
 * @param {number} n
 */
function axisToPwm(n) {
  const x = Math.max(-1000, Math.min(1000, Number(n) || 0));
  return Math.round(1500 + (x / 1000) * 500);
}

/**
 * @param {number} n
 */
function throttleToPwm(n) {
  const x = Math.max(-1000, Math.min(1000, Number(n) || 0));
  return Math.round(1000 + ((x + 1000) / 2000) * 1000);
}

/**
 * @param {number} sysid
 */
async function sendRcOverrideFrame(sysid) {
  const ctx = buildCommandCtx(sysid);
  if (!ctx) return;
  const v = ensureVehicle(sysid);
  if (!v.manualOverride) return;
  const remote = ctx.getRemote();
  if (!remote) return;
  const { roll, pitch, throttle, yaw } = v.lastRc;
  const msg = new common.RcChannelsOverride();
  msg.targetSystem = ctx.targetSys;
  msg.targetComponent = ctx.targetComponent;
  msg.chan1Raw = axisToPwm(roll);
  msg.chan2Raw = axisToPwm(pitch);
  msg.chan3Raw = throttleToPwm(throttle);
  msg.chan4Raw = axisToPwm(yaw);
  for (let c = 5; c <= 18; c++) {
    msg[`chan${c}Raw`] = UINT16_MAX;
  }
  await sendMavlinkV2Outbound(ctx.transport, remote, msg);
}

/**
 * @param {BridgeLinkCtx} ctx
 */
async function disableManualPilot(ctx) {
  const sysid = ctx.targetSys;
  const v = ensureVehicle(sysid);
  stopRcHoldTimer(sysid);
  v.manualOverride = false;
  v.lastRc = { roll: 0, pitch: 0, throttle: 0, yaw: 0 };
  const remote = ctx.getRemote();
  if (!remote) return;
  await sendRcRelease(ctx);
  const relAlt = v.lastRelativeAltM;
  const airborne = relAlt != null && Number.isFinite(relAlt) && relAlt > 1.25;
  if (airborne) {
    await sendCopterMode(ctx, COPTER_MODES.LOITER);
    await delay(600);
    await sendCopterMode(ctx, COPTER_MODES.LAND);
    console.log(`[mavlink-mqtt-bridge] manual_override OFF sys=${sysid} → LOITER then LAND (airborne ~${relAlt.toFixed(1)}m AHL)`);
  } else {
    console.log(`[mavlink-mqtt-bridge] manual_override OFF sys=${sysid} (ground / low — RC released)`);
  }
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleManualOverrideCommand(payloadText, ctx) {
  if (!ctx.heartbeatSeen) {
    console.warn("[mavlink-mqtt-bridge] manual_override ignored: no HEARTBEAT yet");
    return;
  }
  const remote = ctx.getRemote();
  if (!remote) {
    console.warn("[mavlink-mqtt-bridge] manual_override ignored: no MAVLink link yet (wait for first bytes / HEARTBEAT)");
    return;
  }
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    console.warn("[mavlink-mqtt-bridge] manual_override: invalid JSON");
    return;
  }
  const en = o.enabled === true || o.enabled === 1 || o.enabled === "true";
  const dis = o.enabled === false || o.enabled === 0 || o.enabled === "false";
  if (!en && !dis) {
    console.warn("[mavlink-mqtt-bridge] manual_override: expected enabled boolean");
    return;
  }
  const v = ensureVehicle(ctx.targetSys);
  if (en) {
    v.manualOverride = true;
    v.lastRc = { roll: 0, pitch: 0, throttle: 0, yaw: 0 };
    await sendCopterMode(ctx, COPTER_MODES.ALT_HOLD);
    if (POST_MODE_DELAY_MS > 0) await delay(POST_MODE_DELAY_MS);
    await sendRcOverrideFrame(ctx.targetSys);
    startRcHoldTimer(ctx.targetSys);
    console.log(`[mavlink-mqtt-bridge] manual_override ON sys=${ctx.targetSys} → ALT_HOLD + RC override`);
  } else {
    await disableManualPilot(ctx);
  }
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleRcCommand(payloadText, ctx) {
  const v = ensureVehicle(ctx.targetSys);
  if (!v.manualOverride) return;
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    return;
  }
  const clamp = (x) => Math.max(-1000, Math.min(1000, Number(x) || 0));
  v.lastRc = {
    roll: clamp(o.roll),
    pitch: clamp(o.pitch),
    throttle: clamp(o.throttle ?? o.thr ?? 0),
    yaw: clamp(o.yaw),
  };
  await sendRcOverrideFrame(ctx.targetSys);
}

/**
 * HEARTBEAT drives ctx.armed; optimistic ARM in handleArmCommand is overwritten until FC actually arms.
 * @param {BridgeLinkCtx} ctx
 */
async function waitForHeartbeatArmed(ctx, maxWaitMs) {
  const step = 80;
  let waited = 0;
  while (waited < maxWaitMs) {
    if (ctx.armed) return true;
    await delay(step);
    waited += step;
  }
  return ctx.armed === true;
}

/**
 * @param {BridgeLinkCtx} ctx
 */
async function waitForHeartbeatGuided(ctx, maxWaitMs) {
  const guided = guidedModeForCtx(ctx);
  const step = 80;
  let waited = 0;
  while (waited < maxWaitMs) {
    if (ctx.apCustomMode === guided) return true;
    await delay(step);
    waited += step;
  }
  return ctx.apCustomMode === guided;
}

function main() {
  console.log(
    "[mavlink-mqtt-bridge] build: goto + arm + mode + takeoff MQTT (if you only see goto+arm in subscribe logs, pull latest script and restart)"
  );
  console.log("[mavlink-mqtt-bridge] build: goto uses SET_POSITION_TARGET_GLOBAL_INT (not DO_REPOSITION)");
  if (BRIDGE_CLI.useSerial) {
    console.log(
      `[mavlink-mqtt-bridge] Input: SERIAL ${BRIDGE_CLI.serialPath} @ ${BRIDGE_CLI.baud} baud (set MAVLINK_SERIAL_* or --serial / --baud)`
    );
  } else {
    console.log(`[mavlink-mqtt-bridge] Input: UDP ${UDP_HOST}:${UDP_PORT} (MAVLINK_UDP_HOST / MAVLINK_UDP_PORT)`);
  }
  console.log("[mavlink-mqtt-bridge] MQTT broker (MQTT_BROKER_URL):", MQTT_URL);
  console.log(
    "[mavlink-mqtt-bridge] Telemetry prefix (MAVLINK_MQTT_TOPIC_PREFIX or from MAVLINK_MQTT_TOPIC):",
    TELEM_PREFIX,
    "→ publishes",
    `${TELEM_PREFIX}/<sysid> (multi-SITL: sysid 1,2,3…); map filter: ${TELEM_PREFIX}/#`
  );
  if (GOTO_AUTO_ARM) {
    console.log(
      `[mavlink-mqtt-bridge] MAVLINK_GOTO_AUTO_ARM: will arm before each goto${GOTO_ARM_FORCE ? " (force 21196)" : ""}`
    );
  } else if (GOTO_TAKEOFF_REL_BELOW_M > 0) {
    console.log(
      "[mavlink-mqtt-bridge] on-ground goto assumes vehicle is armed; else set MAVLINK_GOTO_AUTO_ARM=1 (MAVLINK_GOTO_ARM_FORCE=1 for SITL prearm)"
    );
  }
  if (GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS > 0) {
    console.log(
      `[mavlink-mqtt-bridge] embedded NAV_TAKEOFF cooldown: ${GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS}ms per sysid`
    );
  }
  if (GUIDED_MIN_REL_ALT_M > 0) {
    console.log(
      `[mavlink-mqtt-bridge] GLOBAL_RELATIVE_ALT_INT targets below ${GUIDED_MIN_REL_ALT_M}m AHL are clamped (set MAVLINK_GUIDED_MIN_REL_ALT_M=0 to disable)`
    );
  }
  if (POST_MODE_DELAY_MS > 0 || GOTO_POS_REPEATS > 1) {
    console.log(
      `[mavlink-mqtt-bridge] goto timing: post-mode delay ${POST_MODE_DELAY_MS}ms, position repeats ${GOTO_POS_REPEATS} @ ${GOTO_POS_REPEAT_MS}ms`
    );
  }
  if (GOTO_TAKEOFF_REL_BELOW_M > 0) {
    const skipHint =
      GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M != null
        ? `; skip NAV_TAKEOFF if rel AHL > ${GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M}m (already flying)`
        : "";
    console.log(
      `[mavlink-mqtt-bridge] goto sequence: when rel AHL ≤ ${GOTO_TAKEOFF_REL_BELOW_M}m → NAV_TAKEOFF to command altitude, wait ${GOTO_POST_TAKEOFF_MS}ms, then SET_POSITION (floor alt ${GOTO_TAKEOFF_ALT_M}m if no MSL in goto)${skipHint}`
    );
  }
  console.log(
    `[mavlink-mqtt-bridge] takeoff: wait for HEARTBEAT armed ≤${TAKEOFF_ARM_WAIT_MS}ms, GUIDED ≤${TAKEOFF_GUIDED_WAIT_MS}ms (env MAVLINK_TAKEOFF_ARM_WAIT_MS / MAVLINK_TAKEOFF_GUIDED_WAIT_MS)`
  );
  if (/emqx\.io|hivemq\.com|test\.mosquitto\.org/i.test(MQTT_URL) && COMMAND_PREFIX === "gcs/commands") {
    console.warn(
      "[mavlink-mqtt-bridge] WARNING: public broker + default MQTT_COMMAND_TOPIC_PREFIX=gcs/commands — " +
        "anyone can publish JSON to gcs/commands/drone/<id>/arm (e.g. {\"arm\":false}) and DISARM your vehicle. " +
        "Set MQTT_COMMAND_TOPIC_PREFIX to a long random path (same value in Next.js .env.local) or use a private MQTT broker."
    );
  }
  mqttClient = mqtt.connect(MQTT_URL, { reconnectPeriod: 3000 });

  mqttClient.on("error", (err) => console.error("[mavlink-mqtt-bridge] MQTT error:", err.message || err));

  const cmdTopicRe = new RegExp(
    "^" + escapeRegex(COMMAND_PREFIX) + "/drone/([^/]+)/(goto|arm|mode|takeoff|manual_override|rc)$"
  );

  mqttClient.on("message", (topic, buf) => {
    const m = topic.match(cmdTopicRe);
    if (!m) return;
    if (process.env.MAVLINK_LOG_MQTT_INBOUND === "1" || TRACE) {
      const preview = buf.length <= 600 ? buf.toString() : buf.toString("utf8", 0, 600) + "…";
      console.log(`[${bts()}] [mavlink-mqtt-bridge] MQTT ← ${topic}  ${preview}`);
    }
    if (!GCS_COMMANDS_ENABLED) return;
    if (!linkApi) {
      console.warn("[mavlink-mqtt-bridge] command dropped (MAVLink link not ready yet):", topic);
      return;
    }
    const segment = m[1];
    const cmd = m[2];
    const sysid = segmentToSysid(segment);
    if (sysid == null) {
      console.warn("[mavlink-mqtt-bridge] unknown command segment (use 1–255 or sitl):", segment);
      return;
    }
    const ctx = buildCommandCtx(sysid);
    if (!ctx) {
      console.warn(`[mavlink-mqtt-bridge] ${cmd} ignored: no HEARTBEAT for MAVLink sys=${sysid} yet`);
      return;
    }
    const text = buf.toString();
    if (cmd === "goto") {
      handleGotoCommand(text, ctx).catch((e) => console.error("[mavlink-mqtt-bridge] goto:", e.message || e));
    } else if (cmd === "arm") {
      handleArmCommand(text, ctx).catch((e) => console.error("[mavlink-mqtt-bridge] arm:", e.message || e));
    } else if (cmd === "mode") {
      handleModeCommand(text, ctx).catch((e) => console.error("[mavlink-mqtt-bridge] mode:", e.message || e));
    } else if (cmd === "takeoff") {
      handleTakeoffCommand(text, ctx).catch((e) => console.error("[mavlink-mqtt-bridge] takeoff:", e.message || e));
    } else if (cmd === "manual_override") {
      handleManualOverrideCommand(text, ctx).catch((e) =>
        console.error("[mavlink-mqtt-bridge] manual_override:", e.message || e)
      );
    } else if (cmd === "rc") {
      handleRcCommand(text, ctx).catch((e) => console.error("[mavlink-mqtt-bridge] rc:", e.message || e));
    }
  });

  mqttClient.on("connect", () => {
    console.log(`[mavlink-mqtt-bridge] MQTT connected ${MQTT_URL}`);
    if (!linkSessionPromise) {
      linkSessionPromise = BRIDGE_CLI.useSerial
        ? startSerial(mqttClient, { path: BRIDGE_CLI.serialPath, baudRate: BRIDGE_CLI.baud })
        : startUdp(mqttClient);
    }
    linkSessionPromise
      .then((api) => {
        linkApi = api;
        if (!GCS_COMMANDS_ENABLED) return;
        const gotoT = `${COMMAND_PREFIX}/drone/+/goto`;
        const armT = `${COMMAND_PREFIX}/drone/+/arm`;
        const modeT = `${COMMAND_PREFIX}/drone/+/mode`;
        const takeoffT = `${COMMAND_PREFIX}/drone/+/takeoff`;
        const manT = `${COMMAND_PREFIX}/drone/+/manual_override`;
        const rcT = `${COMMAND_PREFIX}/drone/+/rc`;
        // scdrone: QoS 1 — at-least-once. Over a real network a QoS 0 command is simply
        // lost on a dropped packet, and nothing upstream would know.
        mqttClient.subscribe([gotoT, armT, modeT, takeoffT, manT, rcT], { qos: 1 }, (err) => {
          if (err) console.error("[mavlink-mqtt-bridge] subscribe failed:", err.message || err);
          else {
            console.log(
              "[mavlink-mqtt-bridge] Commands ← per-vehicle (MAVLink sysid):\n  ",
              gotoT,
              "\n  ",
              armT,
              "\n  ",
              modeT,
              "\n  ",
              takeoffT,
              "\n  ",
              manT,
              "\n  ",
              rcT,
              "\n  (e.g. gcs/commands/drone/1/goto … gcs/commands/drone/3/goto; legacy segment `sitl` → sys 1)"
            );
          }
        });
      })
      .catch((e) => {
        console.error(e);
        process.exit(1);
      });
  });
}

/**
 * @param {import('mqtt').MqttClient} mq
 * @param {*} packet  Parsed MAVLink packet from node-mavlink
 */
function onMavlinkTelemetryPacket(mq, packet) {
  const sysid = packet.header.sysid;
  if (sysid < 1 || sysid >= 255) return;

  const clazz = REGISTRY[packet.header.msgid];
  if (!clazz) return;
  const data = packet.protocol.data(packet.payload, clazz);

  if (packet.header.msgid === common.CommandAck.MSG_ID) {
    const cmd = data.command;
    const res = data.result;
    if (
      LOG_COMMAND_ACK ||
      cmd === common.MavCmd.COMPONENT_ARM_DISARM ||
      cmd === common.MavCmd.DO_SET_MODE ||
      cmd === common.MavCmd.DO_REPOSITION ||
      cmd === common.MavCmd.NAV_TAKEOFF
    ) {
      console.log(
        `[mavlink-mqtt-bridge] COMMAND_ACK sys=${sysid} ${mavCmdLabel(cmd)} → ${mavResultLabel(res)}`
      );
    }
    /** scdrone: publish every ack, so the platform can tell "sent" from "accepted" from
     *  "refused by the autopilot". Logging alone left the operator blind to a refusal. */
    publishVehicleEvent(mq, sysid, "ack", {
      command: mavCmdLabel(cmd),
      command_id: cmd,
      result: mavResultLabel(res),
      result_id: res,
    });
    return;
  }

  if (packet.header.msgid === common.ParamValue.MSG_ID) {
    // FC echoes PARAM_VALUE after committing a PARAM_SET. Resolve any waiter that
    // was gated on this (sysid, paramId) pair so the caller can stop waiting early.
    const paramId = typeof data.paramId === "string" ? data.paramId.trim() : "";
    if (paramId) deliverParamAck(sysid, paramId);
    return;
  }

  if (packet.header.msgid === minimal.Heartbeat.MSG_ID) {
    const v = ensureVehicle(sysid);
    v.targetComp = packet.header.compid;
    v.apCustomMode = data.customMode != null ? Number(data.customMode) : 0;
    const bm = data.baseMode != null ? Number(data.baseMode) : 0;
    v.armed = (bm & minimal.MavModeFlag.SAFETY_ARMED) !== 0;
    v.mavType = data.type != null ? Number(data.type) : 0; // MAV_TYPE int (see MAVLink common spec)
    if (!v.firstHeartbeatLogged) {
      v.firstHeartbeatLogged = true;
      v.heartbeatSeen = true;
      console.log(`[mavlink-mqtt-bridge] HEARTBEAT MAVLink sys=${sysid} comp=${packet.header.compid}`);
    }
    return;
  }

  const v = vehicleBySys.get(sysid);
  if (!v || !v.heartbeatSeen) return;

  if (packet.header.msgid === common.HomePosition.MSG_ID) {
    v.homeAltMsl = data.altitude != null ? data.altitude / 1000 : null;
    if (DEBUG && v.homeAltMsl != null) console.log("[mavlink-mqtt-bridge] HOME sys=", sysid, "alt MSL m", v.homeAltMsl);
    return;
  }

  if (packet.header.msgid === common.GlobalPositionInt.MSG_ID) {
    const lastPos = { lat: data.lat / 1e7, lon: data.lon / 1e7 };
    v.lastAltM = data.alt != null ? data.alt / 1000 : null;
    v.lastRelativeAltM = data.relativeAlt != null ? data.relativeAlt / 1000 : null;
    const vx = data.vx != null ? data.vx / 100 : 0;
    const vy = data.vy != null ? data.vy / 100 : 0;
    /** scdrone: keep the velocity vector, not just its magnitude. MAVLink reports NED
     *  in cm/s; publish it in that frame and let the consumer convert. */
    const vz = data.vz != null ? data.vz / 100 : 0;
    v.lastVelNed = { n: vx, e: vy, d: vz };
    const lastSpeed = Math.hypot(vx, vy);
    /** Fallback only: VFR_HUD provides true compass yaw. Use velocity-derived course only if we've never received heading. */
    if (v.lastHeadingDeg == null && lastSpeed > 0.25) {
      let lastHeadingDeg = (Math.atan2(vy, vx) * 180) / Math.PI;
      if (lastHeadingDeg < 0) lastHeadingDeg += 360;
      v.lastHeadingDeg = lastHeadingDeg;
    }
    v.lastSpeed = lastSpeed;

    const now = Date.now();
    if (now - v.lastPublish < MIN_MS) return;
    v.lastPublish = now;

    const telemTopic = telemetryTopicForSysid(sysid);
    const vehicleClass = vehicleClassFromMavType(v.mavType ?? 0);
    const payload = {
      vehicle_id: vehicleIdForSysid(sysid, vehicleClass),
      vehicle_type: vehicleClass,
      latitude: lastPos.lat,
      longitude: lastPos.lon,
    };
    if (v.lastAltM != null) payload.altitude = v.lastAltM;
    if (v.lastRelativeAltM != null && Number.isFinite(v.lastRelativeAltM)) {
      payload.relative_alt_m = Number(v.lastRelativeAltM.toFixed(2));
    }
    if (v.lastSpeed != null && !Number.isNaN(v.lastSpeed)) payload.speed_m_s = Number(v.lastSpeed.toFixed(2));
    if (v.lastVelNed) {
      payload.vel_n_m_s = Number(v.lastVelNed.n.toFixed(2));
      payload.vel_e_m_s = Number(v.lastVelNed.e.toFixed(2));
      payload.vel_d_m_s = Number(v.lastVelNed.d.toFixed(2));
    }
    if (v.lastHeadingDeg != null && Number.isFinite(v.lastHeadingDeg)) {
      payload.heading_deg = Number(v.lastHeadingDeg.toFixed(1));
    }
    if (v.lastBatPct != null) payload.battery_percent = v.lastBatPct;
    payload.armed = !!v.armed;
    // scdrone: what kind of vehicle this is, from its HEARTBEAT, so the platform can
    // treat a plane or a rover as one — and name its mode from the right table.
    if (v.mavType) {
      payload.mav_type = v.mavType;
      payload.vehicle_class = vehicleClassFromMavType(v.mavType);
    }
    if (typeof v.apCustomMode === "number") {
      payload.mode_id = v.apCustomMode;
      const name = modeNameFor(v.mavType, v.apCustomMode);
      if (name) payload.mode = name;
    }
    if (typeof v.lastEkfOk === "boolean") payload.ekf_ok = v.lastEkfOk;
    if (typeof v.lastEkfFlags === "number") payload.ekf_flags_raw = v.lastEkfFlags;
    if (typeof v.lastGpsFix === "number") payload.gps_fix = v.lastGpsFix;
    if (typeof v.lastGpsSats === "number") payload.gps_sats = v.lastGpsSats;
    if (typeof v.lastPrearmOk === "boolean") payload.prearm_ok = v.lastPrearmOk;

    const json = JSON.stringify(payload);
    dbWriteTelemetry(telemTopic, payload);
    mq.publish(telemTopic, json, { qos: 0 }, (err) => {
      if (err) console.error("[mavlink-mqtt-bridge] publish failed:", err.message || err);
      else if (DEBUG) console.log("[mavlink-mqtt-bridge]", telemTopic, json);
    });
  } else if (common.VfrHud && packet.header.msgid === common.VfrHud.MSG_ID) {
    /** Actual vehicle compass yaw (deg, 0..359). Beats velocity-derived heading because copters keep yaw while hovering or drifting slowly. */
    const h = typeof data.heading === "number" ? data.heading : null;
    if (h != null && Number.isFinite(h) && h >= 0) {
      v.lastHeadingDeg = ((h % 360) + 360) % 360;
    }
  } else if (packet.header.msgid === common.StatusText.MSG_ID) {
    /** scdrone: the autopilot's own explanations — "PreArm: GPS not healthy", "Arm: Land
     *  mode not armable". The reason behind a FAILED ack usually only exists here. */
    const text = typeof data.text === "string" ? data.text.replace(/\0+$/, "").trim() : "";
    if (text) {
      publishVehicleEvent(mq, sysid, "status", { severity: Number(data.severity ?? 6), text });
    }
  } else if (packet.header.msgid === common.GpsRawInt.MSG_ID) {
    /** scdrone: fix quality, so "no position" can be told apart from "no GPS lock". */
    v.lastGpsFix = typeof data.fixType === "number" ? data.fixType : null;
    v.lastGpsSats = typeof data.satellitesVisible === "number" && data.satellitesVisible !== 255
      ? data.satellitesVisible : null;
  } else if (packet.header.msgid === common.SysStatus.MSG_ID) {
    const br = data.batteryRemaining;
    if (typeof br === "number" && br >= 0 && br <= 100) v.lastBatPct = br;
    /** scdrone: the autopilot's own pre-arm verdict. "EKF has a position" is not enough —
     *  SITL refused to arm ("Need Position Estimate") with that flag already set. Only
     *  meaningful when the FC reports the check as present. */
    const PREARM = 0x10000000; // MAV_SYS_STATUS_PREARM_CHECK
    const present = Number(data.onboardControlSensorsPresent ?? 0);
    const health = Number(data.onboardControlSensorsHealth ?? 0);
    v.lastPrearmOk = (present & PREARM) !== 0 ? (health & PREARM) !== 0 : null;
  } else if (packet.header.msgid === ardupilotmega.EkfStatusReport.MSG_ID) {
    /** scdrone: EKF_STATUS_REPORT is in the ardupilotmega dialect, not common. Checked
     *  against `common` it never matched, so ekf_ok was never published at all. */
    const flags = typeof data.flags === "number" ? data.flags : 0;
    v.lastEkfFlags = flags;
    // ArduCopter EKF flags: 1=VELOCITY, 2=POS_HORIZ_REL, 4=POS_HORIZ_ABS,
    // 8=POS_VERT_ABS, 16=POS_VERT_AGL, 32=CONST_POS_MODE, 64=PRED_POS_HORIZ_REL,
    // 128=PRED_POS_HORIZ_ABS. POS_HORIZ_ABS (4) means the filter has a solid
    // global position fix — treat anything else as "not healthy for motion".
    v.lastEkfOk = (flags & 4) !== 0;
  }
}

/**
 * @param {import('mqtt').MqttClient} mq
 * @param {{ path: string, baudRate: number }} opts
 */
function startSerial(mq, opts) {
  let SerialPort;
  try {
    ({ SerialPort } = require("serialport"));
  } catch (_) {
    return Promise.reject(
      new Error("Serial mode requires `serialport`. From frontend/: npm install serialport")
    );
  }

  const input = new PassThrough();
  const reader = input.pipe(new MavLinkPacketSplitter()).pipe(new MavLinkPacketParser());

  let inboundSeen = false;
  const DUMMY_PEER = { address: "127.0.0.1", port: 0 };
  const getRemote = () => (inboundSeen ? DUMMY_PEER : null);

  const port = new SerialPort({ path: opts.path, baudRate: opts.baudRate, autoOpen: false });

  port.on("data", (buf) => {
    if (!inboundSeen) {
      inboundSeen = true;
      console.log(`[mavlink-mqtt-bridge] MAVLink serial RX on ${opts.path} (${opts.baudRate} baud)`);
    }
    input.write(buf);
  });

  port.on("error", (err) => {
    console.error("[mavlink-mqtt-bridge] Serial error:", err.message || err);
    process.exit(1);
  });

  reader.on("data", (packet) => onMavlinkTelemetryPacket(mq, packet));

  return new Promise((resolve, reject) => {
    port.open((err) => {
      if (err) {
        reject(err);
        return;
      }
      console.log(
        `[mavlink-mqtt-bridge] MAVLink serial open ${opts.path} @ ${opts.baudRate} baud (outbound on same port; match FC/SITL SERIAL baud)`
      );
      currentTransport = {
        close: () =>
          new Promise((resolve) => {
            try { port.close(() => resolve()); } catch { resolve(); }
          }),
      };
      resolve({ transport: port, getRemote });
    });
  });
}

/**
 * @param {import('mqtt').MqttClient} mq
 */
function startUdp(mq) {
  const input = new PassThrough();
  const reader = input.pipe(new MavLinkPacketSplitter()).pipe(new MavLinkPacketParser());

  /** @type {{ address: string, port: number } | null} */
  let remote = null;

  const socket = createSocket({ type: "udp4", reuseAddr: true });
  const getRemote = () => remote;

  socket.on("message", (buf, rinfo) => {
    remote = { address: rinfo.address, port: rinfo.port };
    input.write(buf);
  });

  socket.on("error", (err) => {
    if (err && err.code === "EADDRINUSE") {
      console.error(
        `[mavlink-mqtt-bridge] Port ${UDP_PORT} is already in use (only one listener per UDP port).\n` +
          `  • Stop the other process (e.g. npm run mavlink-sitl), or\n` +
          `  • Add a second MAVProxy output and point this bridge there, e.g.\n` +
          `      --out udp:127.0.0.1:14551\n` +
          `    then: MAVLINK_UDP_PORT=14551 npm run mavlink-mqtt-bridge`
      );
    } else {
      console.error("[mavlink-mqtt-bridge] UDP error:", err.message || err);
    }
    process.exit(1);
  });

  reader.on("data", (packet) => onMavlinkTelemetryPacket(mq, packet));

  return new Promise((resolve, reject) => {
    socket.bind(UDP_PORT, UDP_HOST, () => {
      console.log(`[mavlink-mqtt-bridge] MAVLink UDP ${UDP_HOST}:${UDP_PORT} (multi-vehicle: one topic per MAVLink sysid)`);
      currentTransport = {
        close: () =>
          new Promise((resolve) => {
            try { socket.close(() => resolve()); } catch { resolve(); }
          }),
      };
      resolve({ transport: socket, getRemote });
    });
  });
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleGotoCommand(payloadText, ctx) {
  if (!ctx.heartbeatSeen) {
    console.warn("[mavlink-mqtt-bridge] goto ignored: no HEARTBEAT yet");
    return;
  }
  const vGoto = ensureVehicle(ctx.targetSys);
  if (vGoto.manualOverride) {
    console.warn(`[mavlink-mqtt-bridge] goto ignored: manual pilot override active (sys=${ctx.targetSys})`);
    return;
  }
  const remote = ctx.getRemote();
  if (!remote) {
    console.warn("[mavlink-mqtt-bridge] goto ignored: no MAVLink link yet (UDP peer or serial RX)");
    return;
  }
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    console.warn("[mavlink-mqtt-bridge] goto: invalid JSON");
    return;
  }
  const lat = Number(o.lat ?? o.latitude);
  const lng = Number(o.lng ?? o.longitude ?? o.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    console.warn("[mavlink-mqtt-bridge] goto: missing lat/lng");
    return;
  }
  const altRelIn = Number(o.alt_rel_m ?? o.alt_ahl ?? o.alt_above_home);
  let alt = Number(o.alt_msl ?? o.altitude ?? o.alt);
  if (!Number.isFinite(alt)) alt = ctx.lastAltM != null ? ctx.lastAltM : NaN;

  const guidedMode = guidedModeForCtx(ctx);
  const modeCmd = new common.DoSetModeCommand(ctx.targetSys, ctx.targetComponent);
  modeCmd.mode = minimal.MavModeFlag.CUSTOM_MODE_ENABLED;
  modeCmd.customMode = guidedMode;
  modeCmd.customSubmode = 0;
  modeCmd.confirmation = 0;

  /** Ignore vel / accel / yaw-rate; lat/lon always; alt per frame below; yaw unmasked only if caller provided yaw_deg. */
  let typeMask =
    common.PositionTargetTypemask.VX_IGNORE |
    common.PositionTargetTypemask.VY_IGNORE |
    common.PositionTargetTypemask.VZ_IGNORE |
    common.PositionTargetTypemask.AX_IGNORE |
    common.PositionTargetTypemask.AY_IGNORE |
    common.PositionTargetTypemask.AZ_IGNORE |
    common.PositionTargetTypemask.YAW_IGNORE |
    common.PositionTargetTypemask.YAW_RATE_IGNORE;

  /** Optional commanded yaw (deg, 0=N). When present, clear YAW_IGNORE and set posCmd.yaw (rad). */
  const yawDegIn = Number(o.yaw_deg);
  const haveYaw = Number.isFinite(yawDegIn);
  let yawRad = 0;
  if (haveYaw) {
    const yawDegNorm = ((yawDegIn % 360) + 360) % 360;
    // MAVLink convention: yaw in radians, 0 = North, positive CW (matches compass bearing).
    yawRad = (yawDegNorm * Math.PI) / 180;
    typeMask &= ~common.PositionTargetTypemask.YAW_IGNORE;
  }

  let altForMsg = 0;
  let frame = common.MavFrame.GLOBAL_INT;
  if (Number.isFinite(altRelIn) && altRelIn > 0 && altRelIn < 400) {
    frame = common.MavFrame.GLOBAL_RELATIVE_ALT_INT;
    altForMsg = altRelIn;
  } else if (ctx.homeAltMsl != null && Number.isFinite(alt) && Number.isFinite(ctx.homeAltMsl)) {
    frame = common.MavFrame.GLOBAL_RELATIVE_ALT_INT;
    altForMsg = alt - ctx.homeAltMsl;
  } else if (Number.isFinite(alt)) {
    frame = common.MavFrame.GLOBAL_INT;
    altForMsg = alt;
  } else if (ctx.lastRelativeAltM != null && Number.isFinite(ctx.lastRelativeAltM)) {
    frame = common.MavFrame.GLOBAL_RELATIVE_ALT_INT;
    typeMask |= common.PositionTargetTypemask.Z_IGNORE;
    altForMsg = 0;
  } else {
    typeMask |= common.PositionTargetTypemask.Z_IGNORE;
    altForMsg = 0;
  }

  if (frame === common.MavFrame.GLOBAL_RELATIVE_ALT_INT && GUIDED_MIN_REL_ALT_M > 0 && altForMsg < GUIDED_MIN_REL_ALT_M) {
    if (DEBUG) {
      console.log(
        `[mavlink-mqtt-bridge] goto: clamp rel alt ${altForMsg.toFixed(2)}m → ${GUIDED_MIN_REL_ALT_M}m (copter needs AHL > 0 to move from ground)`
      );
    }
    altForMsg = GUIDED_MIN_REL_ALT_M;
  }

  const posCmd = new common.SetPositionTargetGlobalInt();
  posCmd.timeBootMs = 0;
  posCmd.targetSystem = ctx.targetSys;
  posCmd.targetComponent = ctx.targetComponent;
  posCmd.coordinateFrame = frame;
  posCmd.typeMask = typeMask;
  posCmd.latInt = Math.round(lat * 1e7);
  posCmd.lonInt = Math.round(lng * 1e7);
  posCmd.alt = altForMsg;
  if (haveYaw) posCmd.yaw = yawRad;

  const zIgnored = (typeMask & common.PositionTargetTypemask.Z_IGNORE) !== 0;
  /** NAV_TAKEOFF param7: meters above home (AHL), aligned with guided target when possible. */
  let takeoffRelM;
  if (frame === common.MavFrame.GLOBAL_RELATIVE_ALT_INT && !zIgnored) {
    takeoffRelM = altForMsg;
  } else if (frame === common.MavFrame.GLOBAL_RELATIVE_ALT_INT && zIgnored) {
    takeoffRelM = Math.max(GOTO_TAKEOFF_ALT_M, GUIDED_MIN_REL_ALT_M > 0 ? GUIDED_MIN_REL_ALT_M : 3);
  } else if (frame === common.MavFrame.GLOBAL_INT && ctx.homeAltMsl != null && Number.isFinite(ctx.homeAltMsl)) {
    takeoffRelM = Math.max(0, altForMsg - ctx.homeAltMsl);
  } else {
    takeoffRelM = Math.max(GOTO_TAKEOFF_ALT_M, GUIDED_MIN_REL_ALT_M > 0 ? GUIDED_MIN_REL_ALT_M : 3);
  }
  takeoffRelM = Math.min(120, Math.max(takeoffRelM, GUIDED_MIN_REL_ALT_M > 0 ? GUIDED_MIN_REL_ALT_M : 2, 2));

  if (GOTO_AUTO_ARM && !ctx.armed) {
    const armCmd = new common.ComponentArmDisarmCommand(ctx.targetSys, ctx.targetComponent);
    armCmd.arm = 1;
    armCmd.force = GOTO_ARM_FORCE ? 21196 : 0;
    armCmd.confirmation = 0;
    await sendMavlinkV2Outbound(ctx.transport, remote, armCmd);
    if (DEBUG) console.log("[mavlink-mqtt-bridge] goto: GOTO_AUTO_ARM (vehicle was not armed — waiting for HEARTBEAT armed)");
    const armedOk = await waitForHeartbeatArmed(ctx, TAKEOFF_ARM_WAIT_MS);
    if (!armedOk) {
      console.warn(
        `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: ARM sent but still disarmed after ${TAKEOFF_ARM_WAIT_MS}ms — check prearm / USB safety`
      );
    }
    await delay(GOTO_ARM_FORCE ? 200 : 250);
  } else if (GOTO_AUTO_ARM && ctx.armed && DEBUG) {
    console.log("[mavlink-mqtt-bridge] goto: skip GOTO_AUTO_ARM (already armed — avoids duplicate ARM)");
  }

  const needModeSwitch = ctx.apCustomMode !== guidedMode;
  if (needModeSwitch) {
    await sendMavlinkV2Outbound(ctx.transport, remote, modeCmd);
    if (POST_MODE_DELAY_MS > 0) {
      await delay(POST_MODE_DELAY_MS);
    }
  }

  // Rovers have no takeoff — never emit an embedded NAV_TAKEOFF for them (ArduRover NAKs it).
  const skipEmbeddedTakeoff =
    o.skip_embedded_takeoff === true ||
    o.skip_takeoff === true ||
    vehicleClassFromMavType(ctx.mavType) === "rover";
  let didTakeoff = false;
  const relNow = ctx.lastRelativeAltM;
  const looksAirborne =
    GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M != null &&
    relNow != null &&
    Number.isFinite(relNow) &&
    relNow > GOTO_SKIP_TAKEOFF_IF_REL_ABOVE_M;
  // If we have no altitude telemetry yet (fresh SITL, just armed), ASSUME on-ground and take off.
  // Previously we skipped NAV_TAKEOFF when relNow was null, then SET_POSITION silently failed on
  // a grounded drone — user-visible symptom was "armed, went to GUIDED, then disarmed, never flew".
  const relKnown = relNow != null && Number.isFinite(relNow);
  const lowEnoughForTakeoff =
    !skipEmbeddedTakeoff &&
    !looksAirborne &&
    GOTO_TAKEOFF_REL_BELOW_M > 0 &&
    (!relKnown || relNow <= GOTO_TAKEOFF_REL_BELOW_M);
  if (lowEnoughForTakeoff) {
    // Don't re-wait for HEARTBEAT armed — we just armed above (AUTO_ARM). A second wait burns
    // a ~1s heartbeat cycle during which ArduCopter's idle auto-disarm can trigger, and then
    // the subsequent NAV_TAKEOFF is skipped. Trust the arm path above and proceed immediately.
    if (!ctx.armed && GOTO_AUTO_ARM) {
      if (DEBUG) {
        console.log(
          `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: arm path done but HEARTBEAT hasn't confirmed yet — sending NAV_TAKEOFF anyway`
        );
      }
    } else if (!ctx.armed) {
      console.warn(
        `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: vehicle disarmed; MAVLINK_GOTO_AUTO_ARM is not set — arm manually or enable auto-arm.`
      );
    }
    {
      const vTake = ensureVehicle(ctx.targetSys);
      const sinceTk = Date.now() - vTake.lastEmbeddedTakeoffMs;
      // Cooldown stops COMMAND_ACK FAILED spam when re-tasking an airborne drone. It must NOT
      // lock out a retry when the drone is still on the ground — that meant the previous embedded
      // NAV_TAKEOFF was rejected (e.g. ARM hadn't latched yet under multi-sysid wait race), and
      // the operator clicking again expects another takeoff, not a SET_POSITION on a grounded
      // vehicle that silently ignores it.
      const droneAirborne = relKnown && relNow > 1.0;
      if (GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS > 0 && sinceTk < GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS && sinceTk >= 0 && droneAirborne) {
        if (DEBUG) {
          console.log(
            `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: skip NAV_TAKEOFF (cooldown ${GOTO_EMBEDDED_TAKEOFF_COOLDOWN_MS - sinceTk}ms left)`
          );
        }
      } else {
        const tk = new common.NavTakeoffCommand(ctx.targetSys, ctx.targetComponent);
        tk.pitch = 0;
        tk.yaw = 0;
        tk.latitude = 0;
        tk.longitude = 0;
        tk.altitude = takeoffRelM;
        tk.confirmation = 0;
        await sendMavlinkV2Outbound(ctx.transport, remote, tk);
        vTake.lastEmbeddedTakeoffMs = Date.now();
        didTakeoff = true;
        await delay(GOTO_POST_TAKEOFF_MS);
      }
    }
  }

  /**
   * Optional horizontal speed (m/s). Belt + suspenders:
   *   1. PARAM_SET speed param per MAV_TYPE (WPNAV_SPEED cm/s for copter, WP_SPEED m/s for rover,
   *      TRIM_ARSPD_CM cm/s for fixed-wing) — persistent param, applies to future GUIDED targets.
   *   2. MAV_CMD_DO_CHANGE_SPEED (speedType=1 ground speed, m/s, copter/plane only) — immediate
   *      in-flight override; without it the WPNAV_ACCEL ramp dominates short-leg average speed.
   */
  const speedMps = Number(o.ground_speed_m_s ?? o.speed_m_s);
  let wpnavCm = null;
  let speedChangeSent = false;
  if (Number.isFinite(speedMps) && speedMps > 0) {
    const cls = vehicleClassFromMavType(ctx.mavType ?? 0);
    let paramId, unitsPerMps, minMps, maxMps;
    if (cls === "rover") {
      paramId = "WP_SPEED"; unitsPerMps = 1; minMps = 0.25; maxMps = 20;
    } else if (cls === "fixed_wing") {
      paramId = "TRIM_ARSPD_CM"; unitsPerMps = 100; minMps = 10; maxMps = 40;
    } else {
      paramId = "WPNAV_SPEED"; unitsPerMps = 100; minMps = 0.25; maxMps = 40;
    }
    if (speedMps >= minMps && speedMps <= maxMps) {
      const paramValue = Math.round(speedMps * unitsPerMps);
      // wpnavCm reused for log line compatibility (stores scaled param value)
      wpnavCm = paramValue;
      const pset = new common.ParamSet();
      pset.targetSystem = ctx.targetSys;
      pset.targetComponent = ctx.targetComponent;
      pset.paramId = paramId;
      pset.paramValue = paramValue;
      pset.paramType = common.MavParamType.REAL32;
      // Arm the ack-gate BEFORE sending so the inbound PARAM_VALUE can't slip past us.
      const ackPromise = waitForParamAck(ctx.targetSys, paramId, PARAM_ACK_TIMEOUT_MS);
      await sendMavlinkV2Outbound(ctx.transport, remote, pset);
      const acked = await ackPromise;
      // On ack-timeout (or when gate disabled via env) keep the historical 120ms safety delay
      // so SET_POSITION_TARGET doesn't trail PARAM_SET by zero on a borderline FC.
      if (!acked) await delay(120);
      if (DEBUG) {
        console.log(
          `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: PARAM_SET ${paramId}=${paramValue} (${speedMps.toFixed(2)} m/s, ${cls}) ack=${acked ? "yes" : "timeout"}`
        );
      }
      // DO_CHANGE_SPEED — immediate override for copter/plane; rovers use WP_SPEED only.
      if (cls !== "rover") {
        const dcs = new common.DoChangeSpeedCommand(ctx.targetSys, ctx.targetComponent);
        dcs.speedType = 1;
        dcs.speed = speedMps;
        dcs.throttle = -1;
        dcs.confirmation = 0;
        await sendMavlinkV2Outbound(ctx.transport, remote, dcs);
        speedChangeSent = true;
        if (DEBUG) {
          console.log(
            `[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: DO_CHANGE_SPEED ${speedMps.toFixed(2)} m/s (ground)`
          );
        }
      }
    } else if (DEBUG) {
      console.log(`[mavlink-mqtt-bridge] goto sys=${ctx.targetSys}: speed ${speedMps.toFixed(2)} m/s outside ${cls} range [${minMps}, ${maxMps}] — skipped`);
    }
  }

  for (let i = 0; i < GOTO_POS_REPEATS; i++) {
    if (i > 0 && GOTO_POS_REPEAT_MS > 0) {
      await delay(GOTO_POS_REPEAT_MS);
    }
    await sendMavlinkV2Outbound(ctx.transport, remote, posCmd);
  }

  const frameName = frame === common.MavFrame.GLOBAL_RELATIVE_ALT_INT ? "GLOBAL_RELATIVE_ALT_INT" : "GLOBAL_INT";
  const seqParts = [];
  if (needModeSwitch) seqParts.push("DO_SET_MODE GUIDED");
  if (didTakeoff) seqParts.push(`NAV_TAKEOFF ${takeoffRelM.toFixed(1)}m AHL`);
  if (wpnavCm != null) seqParts.push(`PARAM_SET speed=${wpnavCm}`);
  if (speedChangeSent) seqParts.push(`DO_CHANGE_SPEED ${speedMps.toFixed(2)} m/s`);
  const yawPart = haveYaw ? ` yaw=${(((yawDegIn % 360) + 360) % 360).toFixed(1)}°` : "";
  seqParts.push(
    `SET_POSITION×${GOTO_POS_REPEATS} ${frameName} lat=${lat.toFixed(6)} lng=${lng.toFixed(6)} alt=${altForMsg.toFixed(2)}${yawPart}`
  );
  console.log(`[${bts()}] [mavlink-mqtt-bridge] goto sys=${ctx.targetSys} → ${seqParts.join(" → ")}`);
  if (DEBUG) console.log("[mavlink-mqtt-bridge] SET_POSITION_TARGET_GLOBAL_INT detail", { frame, altForMsg, typeMask });
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleArmCommand(payloadText, ctx) {
  if (!ctx.heartbeatSeen) {
    console.warn("[mavlink-mqtt-bridge] arm ignored: no HEARTBEAT yet");
    return;
  }
  const remote = ctx.getRemote();
  if (!remote) {
    console.warn("[mavlink-mqtt-bridge] arm ignored: no UDP peer yet");
    return;
  }
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    console.warn("[mavlink-mqtt-bridge] arm: invalid JSON");
    return;
  }
  const hasArm = Object.prototype.hasOwnProperty.call(o, "arm");
  const hasArming = Object.prototype.hasOwnProperty.call(o, "arming");
  if (!hasArm && !hasArming) {
    console.warn("[mavlink-mqtt-bridge] arm: JSON has no arm/arming field — ignoring (would have defaulted to DISARM)");
    return;
  }
  const raw = hasArming ? o.arming : o.arm;
  const arm =
    raw === true ||
    raw === 1 ||
    raw === "true" ||
    raw === "1";
  const disarm =
    raw === false ||
    raw === 0 ||
    raw === "false" ||
    raw === "0";
  if (!arm && !disarm) {
    console.warn("[mavlink-mqtt-bridge] arm: invalid arm value, ignoring");
    return;
  }
  const doArm = arm;
  const force = Number(o.force) === 21196 || o.force === true ? 21196 : 0;
  if (doArm && ctx.armed) {
    if (DEBUG) console.log("[mavlink-mqtt-bridge] arm: skip duplicate MAVLink ARM (already armed)");
    return;
  }
  if (!doArm && !ctx.armed) {
    if (DEBUG) console.log("[mavlink-mqtt-bridge] arm: skip duplicate MAVLink DISARM (already disarmed)");
    return;
  }
  const cmd = new common.ComponentArmDisarmCommand(ctx.targetSys, ctx.targetComponent);
  cmd.arm = doArm ? 1 : 0;
  cmd.force = force;
  cmd.confirmation = 0;
  await sendMavlinkV2Outbound(ctx.transport, remote, cmd);
  ctx.armed = doArm;
  console.log(`[${bts()}] [mavlink-mqtt-bridge] arm sys=${ctx.targetSys} → ${doArm ? "ARM" : "DISARM"}${force ? " (force)" : ""}`);
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleModeCommand(payloadText, ctx) {
  if (!ctx.heartbeatSeen) {
    console.warn("[mavlink-mqtt-bridge] mode ignored: no HEARTBEAT yet");
    return;
  }
  const remote = ctx.getRemote();
  if (!remote) {
    console.warn("[mavlink-mqtt-bridge] mode ignored: no UDP peer yet");
    return;
  }
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    console.warn("[mavlink-mqtt-bridge] mode: invalid JSON");
    return;
  }
  const customMode = resolveCopterCustomMode(o);
  if (customMode == null) {
    console.warn("[mavlink-mqtt-bridge] mode: unknown mode or missing custom_mode");
    return;
  }
  const modeCmd = new common.DoSetModeCommand(ctx.targetSys, ctx.targetComponent);
  modeCmd.mode = minimal.MavModeFlag.CUSTOM_MODE_ENABLED;
  modeCmd.customMode = customMode;
  modeCmd.customSubmode = 0;
  modeCmd.confirmation = 0;
  await sendMavlinkV2Outbound(ctx.transport, remote, modeCmd);
  ctx.apCustomMode = customMode;
  const label =
    Object.keys(COPTER_MODES).find((k) => COPTER_MODES[k] === customMode) || `custom_mode=${customMode}`;
  console.log(`[${bts()}] [mavlink-mqtt-bridge] mode sys=${ctx.targetSys} → DO_SET_MODE ${label}`);
}

/**
 * @param {string} payloadText
 * @param {BridgeLinkCtx} ctx
 */
async function handleTakeoffCommand(payloadText, ctx) {
  if (!ctx.heartbeatSeen) {
    console.warn("[mavlink-mqtt-bridge] takeoff ignored: no HEARTBEAT yet");
    return;
  }
  const remote = ctx.getRemote();
  if (!remote) {
    console.warn("[mavlink-mqtt-bridge] takeoff ignored: no UDP peer yet");
    return;
  }
  let o;
  try {
    o = JSON.parse(payloadText);
  } catch {
    console.warn("[mavlink-mqtt-bridge] takeoff: invalid JSON");
    return;
  }
  let rel = Number(o.alt_rel_m ?? o.alt_ahl ?? o.relative_alt_m);
  if (!Number.isFinite(rel)) {
    const altMsl = Number(o.alt_msl ?? o.altitude ?? o.alt);
    if (Number.isFinite(altMsl) && ctx.homeAltMsl != null && Number.isFinite(ctx.homeAltMsl)) {
      rel = altMsl - ctx.homeAltMsl;
    }
  }
  if (!Number.isFinite(rel)) {
    console.warn(
      "[mavlink-mqtt-bridge] takeoff: need alt_rel_m or alt_msl with known HOME_POSITION (wait for home after boot)"
    );
    return;
  }
  rel = Math.min(120, Math.max(rel, GUIDED_MIN_REL_ALT_M > 0 ? GUIDED_MIN_REL_ALT_M : 2, 2));

  if (!ctx.armed) {
    const armedNow = await waitForHeartbeatArmed(ctx, TAKEOFF_ARM_WAIT_MS);
    if (!armedNow) {
      console.warn(
        `[mavlink-mqtt-bridge] takeoff sys=${ctx.targetSys}: HEARTBEAT still disarmed after ${TAKEOFF_ARM_WAIT_MS}ms — NAV_TAKEOFF will likely fail (prearm or arm not received)`
      );
    }
  }

  const guidedMode = guidedModeForCtx(ctx);
  const modeCmd = new common.DoSetModeCommand(ctx.targetSys, ctx.targetComponent);
  modeCmd.mode = minimal.MavModeFlag.CUSTOM_MODE_ENABLED;
  modeCmd.customMode = guidedMode;
  modeCmd.customSubmode = 0;
  modeCmd.confirmation = 0;

  const needModeSwitch = ctx.apCustomMode !== guidedMode;
  if (needModeSwitch) {
    await sendMavlinkV2Outbound(ctx.transport, remote, modeCmd);
    if (POST_MODE_DELAY_MS > 0) {
      await delay(POST_MODE_DELAY_MS);
    }
    const inGuided = await waitForHeartbeatGuided(ctx, TAKEOFF_GUIDED_WAIT_MS);
    if (!inGuided) {
      console.warn(
        `[mavlink-mqtt-bridge] takeoff sys=${ctx.targetSys}: HEARTBEAT not GUIDED after ${TAKEOFF_GUIDED_WAIT_MS}ms — sending NAV_TAKEOFF anyway`
      );
    }
  }

  const tk = new common.NavTakeoffCommand(ctx.targetSys, ctx.targetComponent);
  tk.pitch = 0;
  tk.yaw = 0;
  tk.latitude = 0;
  tk.longitude = 0;
  tk.altitude = rel;
  tk.confirmation = 0;
  await sendMavlinkV2Outbound(ctx.transport, remote, tk);

  const parts = [];
  if (needModeSwitch) parts.push("DO_SET_MODE GUIDED");
  parts.push(`NAV_TAKEOFF ${rel.toFixed(1)}m AHL`);
  console.log(`[${bts()}] [mavlink-mqtt-bridge] takeoff sys=${ctx.targetSys} → ${parts.join(" → ")}`);
}

async function gracefulShutdown(signal) {
  console.log(`[mavlink-mqtt-bridge] received ${signal} — shutting down`);
  try {
    if (currentTransport) await currentTransport.close();
  } catch (err) {
    console.warn(`[mavlink-mqtt-bridge] transport close error: ${err.message}`);
  }
  try {
    await new Promise((resolve) => {
      try {
        if (mqttClient) mqttClient.end(false, {}, () => resolve());
        else resolve();
      } catch {
        resolve();
      }
    });
  } catch (err) {
    console.warn(`[mavlink-mqtt-bridge] mqtt end error: ${err.message}`);
  }
  process.exit(0);
}

process.on("SIGTERM", () => void gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => void gracefulShutdown("SIGINT"));

main();
