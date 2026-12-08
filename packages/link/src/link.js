// The link service: MAVLink connections to aircraft, relayed to the bridge.
//
// It does for the desktop app what MAVProxy does for the SITL and Docker setups:
//
//   * opens each connection — a serial port (USB flight controller, SiK or LoRa radio), a
//     UDP listener (an aircraft or a MANET radio sending to us), a UDP or TCP endpoint
//   * acts as the ground station: a GCS HEARTBEAT every second, and REQUEST_DATA_STREAM
//     to every autopilot it hears. ArduPilot sends position only once a GCS asks, and the
//     bridge is a pure listener that never asks (CLAUDE.md: do not make it).
//   * relays every frame both ways through one UDP socket, so the bridge sees a single
//     peer and keeps one return address — the reason sitl-up.sh runs one MAVProxy.
//
// Frames from the bridge go to the link the target system was last heard on, or to every
// link when the message names no target (or one never heard). On a shared MANET radio
// that keeps one aircraft's commands off every other aircraft's air time.
//
// Plain JavaScript, like the bridge: it runs in a bare Node (or Electron) process with no
// build step.

import dgram from "node:dgram";
import net from "node:net";
import { EventEmitter } from "node:events";
import mavlink from "node-mavlink";
import { parseUri } from "./uri.js";

export { parseUri };

const { MavLinkPacketSplitter, MavLinkPacketParser, MavLinkProtocolV2, minimal, common, ardupilotmega } = mavlink;
const REGISTRY = { ...minimal.REGISTRY, ...common.REGISTRY, ...ardupilotmega.REGISTRY };

/** Who we are on the MAVLink network: the conventional GCS ids, the same the bridge uses. */
const GCS_SYSID = 255;
const GCS_COMPID = 190;
const HEARTBEAT_MS = 1_000;
/** A connection that drops is reopened this often. USB radios get unplugged. */
const REOPEN_MS = 2_000;
/** Data streams are re-requested this often, and whenever an autopilot reappears. */
const STREAM_REFRESH_MS = 30_000;
/** Silent this long and an autopilot counts as gone, so its return re-requests streams. */
const SYSTEM_LOST_MS = 5_000;
/**
 * A TCP connect to an address where nothing answers (wrong IP, radio off) gets no RST, so
 * without this it sits at "opening" for the OS's two-minute timeout.
 */
const CONNECT_TIMEOUT_MS = 5_000;
/** MAVProxy's default stream rate, which everything measured in SITL ran at. */
const STREAM_HZ = 4;

/** The target system a message is addressed to, or null when it names none. */
function targetOf(packet) {
  const clazz = REGISTRY[packet.header.msgid];
  if (!clazz || !clazz.FIELDS?.some((f) => f.name === "targetSystem")) return null;
  try {
    const t = packet.protocol.data(packet.payload, clazz).targetSystem;
    return t > 0 ? t : null;
  } catch {
    return null;
  }
}

/** Frame a byte stream into MAVLink packets. */
function framer(onPacket) {
  const splitter = new MavLinkPacketSplitter();
  const parser = new MavLinkPacketParser();
  splitter.pipe(parser).on("data", onPacket);
  // A corrupt frame is noise on a radio link, not a reason to stop.
  splitter.on("error", () => {});
  parser.on("error", () => {});
  return (bytes) => splitter.write(bytes);
}

/** One connection to one or more aircraft. */
class Link extends EventEmitter {
  constructor(uri, spec) {
    super();
    this.uri = uri;
    this.spec = spec;
    this.state = "opening";
    this.error = null;
    this.rx = 0;
    this.tx = 0;
    this.closed = false;
    this.feed = framer((p) => this.emit("packet", p));
    this.write = () => {};
  }

  open() {
    if (this.closed) return;
    const { spec } = this;
    // Each open is one generation. A socket's first failure is the reason; the "close" its
    // own teardown then fires must not overwrite "ECONNREFUSED" with "connection closed".
    const gen = (this.gen = (this.gen ?? 0) + 1);
    const fail = (err) => {
      if (this.closed || gen !== this.gen) return;
      this.gen++;
      this.state = "error";
      this.error = err?.message ?? String(err);
      this.teardown?.();
      this.write = () => {};
      clearTimeout(this.reopen);
      this.reopen = setTimeout(() => this.open(), REOPEN_MS);
    };
    const onData = (buf) => { this.rx += buf.length; this.lastRxAt = Date.now(); this.feed(buf); };

    if (spec.kind === "udpin" || spec.kind === "udpout") {
      const sock = dgram.createSocket(spec.host.includes(":") ? "udp6" : "udp4");
      // udpin answers whoever spoke last, as MAVProxy does; udpout always sends to spec.
      let peer = spec.kind === "udpout" ? { address: spec.host, port: spec.port } : null;
      sock.on("message", (buf, rinfo) => { if (spec.kind === "udpin") peer = rinfo; onData(buf); });
      sock.on("error", fail);
      this.write = (buf) => { if (peer) sock.send(buf, peer.port, peer.address); };
      this.teardown = () => sock.close();
      const ready = () => { this.state = "open"; this.error = null; };
      if (spec.kind === "udpin") sock.bind(spec.port, spec.host, ready);
      else sock.bind(0, ready);
    } else if (spec.kind === "tcp") {
      const sock = net.connect(spec.port, spec.host);
      sock.setTimeout(CONNECT_TIMEOUT_MS, () => fail(new Error(`no answer from ${spec.host}:${spec.port}`)));
      sock.on("connect", () => { sock.setTimeout(0); this.state = "open"; this.error = null; });
      sock.on("data", onData);
      sock.on("error", fail);
      sock.on("close", () => fail(new Error("connection closed")));
      this.write = (buf) => { if (sock.writable) sock.write(buf); };
      this.teardown = () => sock.destroy();
    } else {
      import("serialport").then(({ SerialPort }) => {
        if (this.closed) return;
        const port = new SerialPort({ path: spec.path, baudRate: spec.baud, autoOpen: false });
        port.on("data", onData);
        port.on("error", fail);
        port.on("close", () => fail(new Error("port closed")));
        port.open((err) => {
          if (err) return fail(err);
          this.state = "open";
          this.error = null;
        });
        this.write = (buf) => { if (port.isOpen) port.write(buf); };
        this.teardown = () => { if (port.isOpen) port.close(() => {}); };
      }, fail);
    }
  }

  send(buf) {
    this.tx += buf.length;
    this.write(buf);
  }

  close() {
    this.closed = true;
    clearTimeout(this.reopen);
    this.teardown?.();
    this.state = "closed";
  }
}

export class LinkManager extends EventEmitter {
  /** @param {{ bridge: { host: string, port: number }, log?: (msg: string) => void }} opts */
  constructor(opts) {
    super();
    this.bridge = opts.bridge;
    this.log = opts.log ?? (() => {});
    /** @type {Map<string, Link>} */
    this.links = new Map();
    /** sysid → { link, compid, lastSeen, streamsAt, type } */
    this.systems = new Map();
    this.protocol = new MavLinkProtocolV2(GCS_SYSID, GCS_COMPID);
    this.seq = 0;

    // The one socket the bridge sees. It replies to whatever sent it the last datagram.
    this.relay = dgram.createSocket("udp4");
    this.relay.on("message", framer((p) => this.#fromBridge(p)));
    this.relay.on("error", (err) => this.log(`relay: ${err.message}`));
    this.relayReady = new Promise((resolve) => this.relay.bind(0, "127.0.0.1", resolve));
    this.timer = setInterval(() => this.#beat(), HEARTBEAT_MS);
  }

  /** Make the open links exactly `uris`. Unknown forms are reported, not thrown. */
  setLinks(uris) {
    const want = new Set(uris);
    for (const [uri, link] of this.links) {
      if (want.has(uri)) continue;
      link.close();
      this.links.delete(uri);
      for (const [sysid, s] of this.systems) if (s.link === link) this.systems.delete(sysid);
      this.log(`closed ${uri}`);
    }
    for (const uri of want) {
      if (this.links.has(uri)) continue;
      let spec;
      try { spec = parseUri(uri); } catch (err) {
        this.links.set(uri, Object.assign(new EventEmitter(), { uri, state: "error", error: err.message, rx: 0, tx: 0, send() {}, close() {} }));
        continue;
      }
      const link = new Link(uri, spec);
      link.on("packet", (p) => this.#fromAircraft(link, p));
      this.links.set(uri, link);
      link.open();
      this.log(`opening ${uri}`);
    }
  }

  /** What the Connect panel shows. */
  status() {
    const now = Date.now();
    return [...this.links.values()].map((l) => ({
      uri: l.uri,
      state: l.state,
      error: l.error,
      rxBytes: l.rx,
      txBytes: l.tx,
      lastRxMs: l.lastRxAt ? now - l.lastRxAt : null,
      systems: [...this.systems].filter(([, s]) => s.link === l).map(([sysid, s]) => ({ sysid, type: s.type, lastHeartbeatMs: now - s.lastSeen })),
    }));
  }

  async close() {
    clearInterval(this.timer);
    for (const l of this.links.values()) l.close();
    this.links.clear();
    await new Promise((r) => this.relay.close(r));
  }

  #frame(msg) {
    return Buffer.from(this.protocol.serialize(msg, this.seq++ & 255));
  }

  #fromAircraft(link, packet) {
    const { sysid, compid, msgid } = packet.header;
    // Our own heartbeats echoed back by a radio, or another GCS on the mesh: not aircraft.
    if (sysid === GCS_SYSID || sysid === 0) return;
    this.relay.send(packet.buffer, this.bridge.port, this.bridge.host);

    if (msgid !== minimal.Heartbeat.MSG_ID) return;
    const hb = packet.protocol.data(packet.payload, minimal.Heartbeat);
    if (hb.type === minimal.MavType.GCS) return;
    const now = Date.now();
    const known = this.systems.get(sysid);
    const returning = !known || now - known.lastSeen > SYSTEM_LOST_MS || known.link !== link;
    const s = known ?? { streamsAt: 0 };
    Object.assign(s, { link, compid, lastSeen: now, type: hb.type });
    this.systems.set(sysid, s);
    if (!known) this.log(`sysid ${sysid} on ${link.uri}`);
    if (returning || now - s.streamsAt > STREAM_REFRESH_MS) this.#requestStreams(sysid, s, now);
  }

  #requestStreams(sysid, s, now) {
    const req = new common.RequestDataStream();
    req.targetSystem = sysid;
    req.targetComponent = s.compid;
    req.reqStreamId = common.MavDataStream.ALL;
    req.reqMessageRate = STREAM_HZ;
    req.startStop = 1;
    s.link.send(this.#frame(req));
    s.streamsAt = now;
  }

  #fromBridge(packet) {
    const target = targetOf(packet);
    const s = target != null ? this.systems.get(target) : null;
    if (s) s.link.send(packet.buffer);
    else for (const l of this.links.values()) l.send(packet.buffer);
  }

  #beat() {
    const hb = new minimal.Heartbeat();
    hb.type = minimal.MavType.GCS;
    hb.autopilot = minimal.MavAutopilot.INVALID;
    hb.baseMode = 0;
    hb.customMode = 0;
    hb.systemStatus = minimal.MavState.ACTIVE;
    hb.mavlinkVersion = 3;
    const buf = this.#frame(hb);
    for (const l of this.links.values()) if (l.state === "open") l.send(buf);
  }
}
