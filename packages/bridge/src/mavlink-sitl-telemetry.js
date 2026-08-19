/**
 * MAVLink 2 UDP client for ArduPilot SITL when MAVProxy (or the vehicle) sends to this host:14550.
 *
 * Binds a UDP socket, parses MAVLink v1/v2 (v2 from SITL), waits for HEARTBEAT, then logs
 * latitude, longitude (from GLOBAL_POSITION_INT), and battery voltage (from SYS_STATUS).
 *
 * Replies are sent to the last remote address:port seen on the socket (required for MAVProxy;
 * do not assume a fixed companion port like 14555).
 *
 * Env (optional):
 *   MAVLINK_UDP_HOST=0.0.0.0
 *   MAVLINK_UDP_PORT=14550
 *     (only one process per port; do not run mavlink-mqtt-bridge on the same port without a second MAVProxy --out)
 *
 * Run from frontend/:
 *   npm run mavlink-sitl
 *   node scripts/mavlink-sitl-telemetry.js
 *
 * This script does NOT use MQTT. Terminal lines are UDP MAVLink only. For AIoT / Map live position
 * use npm run mavlink-mqtt-bridge (same UDP, plus MQTT_BROKER_URL → publish topic).
 */

const { createSocket } = require("dgram");
const { PassThrough } = require("stream");
const {
  MavLinkPacketSplitter,
  MavLinkPacketParser,
  MavLinkProtocolV2,
  minimal,
  common,
  ardupilotmega,
} = require("node-mavlink");

const UINT16_MAX = 65535;

/** @type {import('node-mavlink').MavLinkPacketRegistry} */
const REGISTRY = {
  ...minimal.REGISTRY,
  ...common.REGISTRY,
  ...ardupilotmega.REGISTRY,
};

/**
 * @typedef {Object} MavlinkUdpOptions
 * @property {string} [host='0.0.0.0']
 * @property {number} [port=14550]
 * @property {number} [logIntervalMs=1000] min time between telemetry lines
 */

/**
 * @typedef {Object} MavlinkUdpHandle
 * @property {() => Promise<void>} close
 * @property {import('dgram').Socket} socket
 * @property {() => { address: string, port: number } | null} getRemote last UDP peer (for replies / COMMAND_LONG)
 */

/**
 * Start listening on UDP for MAVLink, wait for HEARTBEAT, then print lat/lon/battery.
 * @param {MavlinkUdpOptions} [options]
 * @returns {Promise<MavlinkUdpHandle>}
 */
function startMavlinkUdpTelemetry(options = {}) {
  const host = options.host ?? process.env.MAVLINK_UDP_HOST ?? "0.0.0.0";
  const port = options.port ?? (Number(process.env.MAVLINK_UDP_PORT) || 14550);
  const logIntervalMs = options.logIntervalMs ?? 1000;

  const input = new PassThrough();
  const splitter = new MavLinkPacketSplitter();
  const parser = new MavLinkPacketParser();
  const reader = input.pipe(splitter).pipe(parser);

  /** @type {{ address: string, port: number } | null} */
  let remote = null;
  let heartbeatSeen = false;
  /** @type {{ lat: number, lon: number } | null} */
  let lastPos = null;
  /** @type {number | null} */
  let lastVolts = null;
  let lastLog = 0;

  const socket = createSocket({ type: "udp4", reuseAddr: true });

  socket.on("message", (buf, rinfo) => {
    remote = { address: rinfo.address, port: rinfo.port };
    input.write(buf);
  });

  reader.on("data", (packet) => {
    const clazz = REGISTRY[packet.header.msgid];
    if (!clazz) return;

    const data = packet.protocol.data(packet.payload, clazz);

    if (packet.header.msgid === minimal.Heartbeat.MSG_ID) {
      if (!heartbeatSeen) {
        heartbeatSeen = true;
        console.log(
          `[MAVLink] HEARTBEAT from system=${packet.header.sysid} component=${packet.header.compid} ` +
            `(autopilot=${data.autopilot}, type=${data.type}, base_mode=${data.baseMode}, custom_mode=${data.customMode})`
        );
      }
      return;
    }

    if (!heartbeatSeen) return;

    if (packet.header.msgid === common.GlobalPositionInt.MSG_ID) {
      lastPos = {
        lat: data.lat / 1e7,
        lon: data.lon / 1e7,
      };
    } else if (packet.header.msgid === common.SysStatus.MSG_ID) {
      if (data.voltageBattery !== UINT16_MAX && data.voltageBattery > 0) {
        lastVolts = data.voltageBattery / 1000;
      }
    } else {
      return;
    }

    const now = Date.now();
    if (now - lastLog < logIntervalMs) return;
    lastLog = now;

    const latStr = lastPos ? lastPos.lat.toFixed(7) : "—";
    const lonStr = lastPos ? lastPos.lon.toFixed(7) : "—";
    const vStr = lastVolts != null ? `${lastVolts.toFixed(2)} V` : "—";
    console.log(`[MAVLink] telemetry  lat=${latStr}  lon=${lonStr}  battery=${vStr}`);
  });

  return new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      console.log(`[MAVLink] listening UDP ${host}:${port} (MAVLink 2 / auto-detect)`);
      resolve({
        socket,
        getRemote: () => remote,
        close: () =>
          new Promise((res, rej) => {
            try {
              input.end();
              socket.close(() => res());
            } catch (e) {
              rej(e);
            }
          }),
      });
    });
  });
}

/**
 * Serialize and send a MAVLink v2 message back to the last UDP peer (MAVProxy / SITL).
 * @param {import('dgram').Socket} socket
 * @param {{ address: string, port: number } | null} remote
 * @param {import('mavlink-mappings').MavLinkData} message
 * @param {number} [gcsSysId=255]
 * @param {number} [gcsCompId=190]
 * @returns {Promise<void>}
 */
let outboundSeq = 0;

/**
 * Serialize a MAVLink v2 message and send over UDP (last peer) or serial (duplex stream).
 * @param {import('dgram').Socket | import('stream').Writable} transport
 * @param {{ address: string, port: number } | null} remote  Required for UDP; ignored for serial `.write`
 * @param {import('mavlink-mappings').MavLinkData} message
 * @param {number} [gcsSysId=255]
 * @param {number} [gcsCompId=190]
 */
function sendMavlinkV2Outbound(transport, remote, message, gcsSysId = 255, gcsCompId = 190) {
  if (!remote) {
    return Promise.reject(new Error("No remote peer yet; wait for incoming packets."));
  }
  const protocol = new MavLinkProtocolV2(gcsSysId, gcsCompId);
  const seq = outboundSeq & 255;
  outboundSeq++;
  const buf = protocol.serialize(message, seq);
  const payload = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (transport && typeof transport.send === "function") {
    return new Promise((resolve, reject) => {
      transport.send(payload, remote.port, remote.address, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  if (transport && typeof transport.write === "function") {
    return new Promise((resolve, reject) => {
      transport.write(payload, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  }
  return Promise.reject(new Error("Unsupported MAVLink transport (need UDP socket or Writable stream)."));
}

function sendMavlinkV2ToPeer(socket, remote, message, gcsSysId = 255, gcsCompId = 190) {
  return sendMavlinkV2Outbound(socket, remote, message, gcsSysId, gcsCompId);
}

module.exports = {
  startMavlinkUdpTelemetry,
  sendMavlinkV2ToPeer,
  sendMavlinkV2Outbound,
  REGISTRY,
};

if (require.main === module) {
  console.log(
    "\n[mavlink-sitl] This process prints MAVLink to the terminal only — it does not publish to MQTT.\n" +
      "  AIoT / Map need:  npm run mavlink-mqtt-bridge  (set MQTT_BROKER_URL + MAVLINK_MQTT_TOPIC in frontend/.env.local)\n" +
      "  Only one listener on UDP :14550: stop this script before the bridge, or use a second MAVProxy --out port.\n"
  );
  startMavlinkUdpTelemetry().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
