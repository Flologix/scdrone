import { describe, expect, test } from "vitest";
import { createPublisher, type MqttLike } from "./mqttClient.js";

/** Minimal fake standing in for an mqtt.MqttClient. */
function fakeClient(opts: { failOn?: string } = {}): MqttLike & { sent: Array<[string, string]> } {
  const sent: Array<[string, string]> = [];
  return {
    sent,
    connected: true,
    publish(topic, payload, _o, cb) {
      if (opts.failOn && topic.includes(opts.failOn)) cb?.(new Error("broker refused"));
      else { sent.push([topic, payload]); cb?.(undefined); }
    },
    subscribe(_t, _o, cb) { cb?.(null, []); },
    on() { return this; },
    endAsync: async () => {},
  };
}

describe("createPublisher", () => {
  test("publishes JSON to the given topic", async () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    await pub.publishJson("gcs/commands/drone/1/goto", { lat: 45, lng: -75 });
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]![0]).toBe("gcs/commands/drone/1/goto");
    expect(JSON.parse(c.sent[0]![1])).toEqual({ lat: 45, lng: -75 });
  });

  test("rejects when the broker reports a publish error", async () => {
    const pub = createPublisher(fakeClient({ failOn: "goto" }));
    await expect(pub.publishJson("gcs/commands/drone/1/goto", {})).rejects.toThrow(/broker refused/);
  });

  test("rejects immediately when the client is disconnected", async () => {
    const c = fakeClient();
    c.connected = false;
    const pub = createPublisher(c);
    await expect(pub.publishJson("t", {})).rejects.toThrow(/mqtt_disconnected/);
  });

  test("reports connection state", () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    expect(pub.isConnected()).toBe(true);
    c.connected = false;
    expect(pub.isConnected()).toBe(false);
  });

  test("omits undefined fields from the payload", async () => {
    // The bridge branches on key presence, so an explicit `undefined` would be
    // serialised away anyway — assert it, so nobody later "fixes" it to null.
    const c = fakeClient();
    await createPublisher(c).publishJson("t", { lat: 45, alt: undefined });
    expect(JSON.parse(c.sent[0]![1])).toEqual({ lat: 45 });
  });

  test("publishes in the order called", async () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    await pub.publishJson("a", { n: 1 });
    await pub.publishJson("b", { n: 2 });
    await pub.publishJson("c", { n: 3 });
    expect(c.sent.map(([t]) => t)).toEqual(["a", "b", "c"]);
  });
});
