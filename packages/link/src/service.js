// The link service on the MQTT bus, so the web app can drive it without sharing a process.
//
//   scdrone/links/desired  ← retained {"links": ["/dev/ttyUSB0:57600", …]}  (the web app)
//   scdrone/links/status   → retained {"at": ms, "links": [...]}              every second
//   scdrone/links/ports    → retained {"at": ms, "ports": [...]}              every 5 s
//
// The web app owns the list (it lives in the `links` table) and republishes it retained on
// start, so whichever of the two comes up first, they converge.

import mqtt from "mqtt";
import { LinkManager } from "./link.js";

export const TOPICS = {
  desired: "scdrone/links/desired",
  status: "scdrone/links/status",
  ports: "scdrone/links/ports",
};

/**
 * @param {{ mqttUrl: string, bridge: { host: string, port: number }, log?: (m: string) => void }} opts
 */
export async function startLinkService(opts) {
  const log = opts.log ?? ((m) => console.log(`[link] ${m}`));
  const mgr = new LinkManager({ bridge: opts.bridge, log });
  await mgr.relayReady;

  const client = mqtt.connect(opts.mqttUrl, { clientId: `scdrone-link-${process.pid}`, reconnectPeriod: 2_000 });
  client.on("connect", () => client.subscribe(TOPICS.desired, { qos: 1 }));
  client.on("message", (topic, payload) => {
    if (topic !== TOPICS.desired) return;
    try {
      const { links } = JSON.parse(payload.toString());
      if (Array.isArray(links)) mgr.setLinks(links.filter((x) => typeof x === "string"));
    } catch (err) {
      log(`ignored a malformed ${TOPICS.desired}: ${err.message}`);
    }
  });

  const publish = (topic, body) => {
    if (client.connected) client.publish(topic, JSON.stringify({ at: Date.now(), ...body }), { qos: 0, retain: true });
  };
  const statusTimer = setInterval(() => publish(TOPICS.status, { links: mgr.status() }), 1_000);
  const listPorts = async () => {
    try {
      const { SerialPort } = await import("serialport");
      // Linux lists every motherboard UART (/dev/ttyS0..31) whether or not anything is
      // wired to it; a radio or flight controller is a USB device with a vendor id.
      const listed = (await SerialPort.list()).filter((p) => !/^\/dev\/ttyS\d+$/.test(p.path) || p.vendorId);
      const ports = listed.map((p) => ({
        path: p.path, manufacturer: p.manufacturer ?? null, product: p.friendlyName ?? p.pnpId ?? null,
        vendorId: p.vendorId ?? null, productId: p.productId ?? null,
      }));
      publish(TOPICS.ports, { ports });
    } catch (err) {
      publish(TOPICS.ports, { ports: [], error: err.message });
    }
  };
  void listPorts();
  const portsTimer = setInterval(listPorts, 5_000);

  return {
    manager: mgr,
    async close() {
      clearInterval(statusTimer);
      clearInterval(portsTimer);
      await mgr.close();
      await client.endAsync();
    },
  };
}
