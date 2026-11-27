"use client";

// Browser MQTT subscription. Feeds the world store directly — no React in the path.
//
// The broker's WebSocket listener is on 9002 (mapped from the container's 9001). The
// browser subscribes to the same topics the server does, so the map sees exactly what
// the planner sees, at the rate the vehicle reports.

import { parseTelemetry } from "@scdrone/commands";
import type { WorldStore } from "./worldStore";

export type FeedHandle = { stop: () => void };

// Unset means "the broker is on the machine serving this page", which is true for the
// Docker setup and lets it work from another computer on the network, not just localhost.
const WS_URL =
  process.env.NEXT_PUBLIC_MQTT_WS_URL ??
  (typeof location === "undefined" ? "ws://127.0.0.1:9002" : `ws://${location.hostname}:9002`);
const TOPIC = `${process.env.NEXT_PUBLIC_MQTT_TELEMETRY_PREFIX ?? "telemetry/drone"}/+`;

export async function startTelemetryFeed(
  store: WorldStore,
  onStatus?: (connected: boolean) => void,
): Promise<FeedHandle> {
  // Dynamic import: the mqtt browser build is sizeable and this only runs client-side.
  const mqtt = (await import("mqtt")).default;
  const client = mqtt.connect(WS_URL, {
    clientId: `scdrone-map-${Math.floor(Math.random() * 1e6)}`,
    reconnectPeriod: 2_000,
  });

  client.on("connect", () => {
    onStatus?.(true);
    client.subscribe(TOPIC, { qos: 0 });
  });
  client.on("close", () => onStatus?.(false));
  client.on("error", () => onStatus?.(false));

  client.on("message", (topic: string, payload: Uint8Array) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(new TextDecoder().decode(payload), Date.now());
    if (sample) store.ingest(sysid, sample);
  });

  return { stop: () => void client.end(true) };
}
