// The link service's claims, checked over real sockets: a fake aircraft on one side, a
// fake bridge on the other.

import { afterEach, describe, expect, test } from "vitest";
import dgram from "node:dgram";
import { once } from "node:events";
import mavlink from "node-mavlink";
import { LinkManager, parseUri } from "./link.js";

const { MavLinkPacketSplitter, MavLinkPacketParser, MavLinkProtocolV2, minimal, common } = mavlink;

/** A UDP endpoint that speaks MAVLink as `sysid` and records every packet it receives. */
async function endpoint(sysid) {
  const sock = dgram.createSocket("udp4");
  const got = [];
  let peer = null;
  const split = new MavLinkPacketSplitter();
  split.pipe(new MavLinkPacketParser()).on("data", (p) => got.push(p));
  sock.on("message", (b, r) => { peer = r; split.write(b); });
  await new Promise((r) => sock.bind(0, "127.0.0.1", r));
  const proto = new MavLinkProtocolV2(sysid, 1);
  let seq = 0;
  return {
    port: sock.address().port, got, sock,
    send(msg, to = peer) { sock.send(Buffer.from(proto.serialize(msg, seq++ & 255)), to.port, to.address); },
    has: (msgid, pred = () => true) => got.some((p) => p.header.msgid === msgid && pred(p)),
  };
}

const heartbeat = (type = minimal.MavType.QUADROTOR) => Object.assign(new minimal.Heartbeat(), {
  type, autopilot: minimal.MavAutopilot.ARDUPILOTMEGA, baseMode: 0, customMode: 0, systemStatus: 3, mavlinkVersion: 3,
});
const commandTo = (target) => Object.assign(new common.CommandLong(), {
  targetSystem: target, targetComponent: 1, command: 176, confirmation: 0,
  _param1: 1, _param2: 4, _param3: 0, _param4: 0, _param5: 0, _param6: 0, _param7: 0,
});
const until = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  while (!pred()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 20)); }
  return true;
};

let cleanup = [];
afterEach(async () => { for (const c of cleanup) await c(); cleanup = []; });

async function rig() {
  const bridge = await endpoint(255);
  const mgr = new LinkManager({ bridge: { host: "127.0.0.1", port: bridge.port } });
  cleanup.push(() => mgr.close(), () => bridge.sock.close());
  return { bridge, mgr };
}

describe("parseUri", () => {
  test("the forms MAVProxy and live-up.sh accept", () => {
    expect(parseUri("/dev/ttyUSB0:57600")).toEqual({ kind: "serial", path: "/dev/ttyUSB0", baud: 57600 });
    expect(parseUri("COM3:115200")).toEqual({ kind: "serial", path: "COM3", baud: 115200 });
    expect(parseUri("/dev/ttyACM0")).toEqual({ kind: "serial", path: "/dev/ttyACM0", baud: 57600 });
    expect(parseUri("udpin:0.0.0.0:14550")).toEqual({ kind: "udpin", host: "0.0.0.0", port: 14550 });
    expect(parseUri("udp:10.0.0.5:14550")).toEqual({ kind: "udpout", host: "10.0.0.5", port: 14550 });
    expect(parseUri("tcp:192.168.4.1:5760")).toEqual({ kind: "tcp", host: "192.168.4.1", port: 5760 });
    expect(() => parseUri("tcp:nohost")).toThrow(/bad_uri/);
    expect(() => parseUri("http://x")).toThrow(/bad_uri/);
  });
});

describe("LinkManager", () => {
  test("acts as the GCS: heartbeats, and asks a new autopilot for its data streams", async () => {
    const { mgr } = await rig();
    const ac = await endpoint(3);
    cleanup.push(() => ac.sock.close());
    mgr.setLinks([`udp:127.0.0.1:${ac.port}`]);
    // udpout: it heartbeats before the aircraft has said anything.
    expect(await until(() => ac.has(minimal.Heartbeat.MSG_ID, (p) => p.header.sysid === 255))).toBe(true);
    // The aircraft answers whoever heartbeated it, as ArduPilot does.
    ac.send(heartbeat());
    expect(await until(() => ac.has(common.RequestDataStream.MSG_ID))).toBe(true);
    const req = ac.got.find((p) => p.header.msgid === common.RequestDataStream.MSG_ID);
    expect(req.protocol.data(req.payload, common.RequestDataStream)).toMatchObject({ targetSystem: 3, reqMessageRate: 4, startStop: 1 });
  });

  test("relays an aircraft's frames to the bridge, and the bridge's back to it", async () => {
    const { bridge, mgr } = await rig();
    const port = 14900 + Math.floor(Math.random() * 90);
    mgr.setLinks([`udpin:127.0.0.1:${port}`]);
    const ac = await endpoint(3);
    cleanup.push(() => ac.sock.close());
    await until(() => mgr.status()[0]?.state === "open");
    ac.send(heartbeat(), { address: "127.0.0.1", port });

    expect(await until(() => bridge.has(minimal.Heartbeat.MSG_ID, (p) => p.header.sysid === 3))).toBe(true);
    expect(await until(() => ac.has(common.RequestDataStream.MSG_ID))).toBe(true);
    expect(mgr.status()[0].systems.map((s) => s.sysid)).toEqual([3]);

    bridge.send(commandTo(3));
    expect(await until(() => ac.has(common.CommandLong.MSG_ID))).toBe(true);
  });

  test("a command for one aircraft goes only to that aircraft's link", async () => {
    const { bridge, mgr } = await rig();
    const base = 14800 + Math.floor(Math.random() * 90);
    mgr.setLinks([`udpin:127.0.0.1:${base}`, `udpin:127.0.0.1:${base + 1}`]);
    const a = await endpoint(1), b = await endpoint(2);
    cleanup.push(() => a.sock.close(), () => b.sock.close());
    await until(() => mgr.status().every((l) => l.state === "open"));
    a.send(heartbeat(), { address: "127.0.0.1", port: base });
    b.send(heartbeat(), { address: "127.0.0.1", port: base + 1 });
    await until(() => mgr.systems.size === 2);

    bridge.send(commandTo(2));
    expect(await until(() => b.has(common.CommandLong.MSG_ID))).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(a.has(common.CommandLong.MSG_ID)).toBe(false);
  });

  test("ignores another ground station's heartbeat — it is not an aircraft", async () => {
    const { bridge, mgr } = await rig();
    const port = 14700 + Math.floor(Math.random() * 90);
    mgr.setLinks([`udpin:127.0.0.1:${port}`]);
    const gcs = await endpoint(254);
    cleanup.push(() => gcs.sock.close());
    await until(() => mgr.status()[0]?.state === "open");
    gcs.send(heartbeat(minimal.MavType.GCS), { address: "127.0.0.1", port });
    await new Promise((r) => setTimeout(r, 300));
    expect(mgr.systems.size).toBe(0);
    expect(gcs.has(common.RequestDataStream.MSG_ID)).toBe(false);
  });

  test("a bad connection string is reported on its link, not thrown", async () => {
    const { mgr } = await rig();
    mgr.setLinks(["nonsense"]);
    expect(mgr.status()).toEqual([expect.objectContaining({ uri: "nonsense", state: "error", error: expect.stringMatching(/bad_uri/) })]);
  });

  test("a TCP endpoint that is not there is retried, and reported meanwhile", async () => {
    const { mgr } = await rig();
    mgr.setLinks(["tcp:127.0.0.1:1"]);
    expect(await until(() => mgr.status()[0].state === "error")).toBe(true);
    expect(mgr.status()[0].error).toMatch(/ECONNREFUSED/);
  });
});

test("a TCP address where nothing answers is reported within seconds, not minutes", async () => {
  const mgr = new LinkManager({ bridge: { host: "127.0.0.1", port: 9 } });
  cleanup.push(() => mgr.close());
  // TEST-NET-1: routable-looking, guaranteed unassigned, so the SYN goes unanswered.
  mgr.setLinks(["tcp:192.0.2.1:5760"]);
  expect(await until(() => mgr.status()[0].state === "error", 7_000)).toBe(true);
  expect(mgr.status()[0].error).toMatch(/no answer from 192\.0\.2\.1:5760/);
}, 10_000);
