// MQTT publishing, wrapped so the rest of the runtime never touches the raw client.
//
// `MqttLike` is the slice of mqtt.MqttClient this package uses. Depending on the
// interface rather than the concrete client is what lets dispatch be tested against a
// fake broker with no network and no timing.

import mqtt from "mqtt";

export type MqttLike = {
  connected: boolean;
  publish(
    topic: string,
    payload: string,
    opts: { qos: 0 | 1 | 2; retain?: boolean },
    cb?: (err?: Error) => void,
  ): void;
  subscribe(
    topic: string | string[],
    opts: { qos: 0 | 1 | 2 },
    cb?: (err: Error | null, granted?: unknown) => void,
  ): void;
  on(event: string, cb: (...args: never[]) => void): unknown;
  endAsync(): Promise<void>;
};

export type Publisher = {
  publishJson(topic: string, payload: unknown): Promise<void>;
  isConnected(): boolean;
};

export function createPublisher(client: MqttLike): Publisher {
  return {
    isConnected: () => client.connected,
    publishJson(topic, payload) {
      return new Promise<void>((resolve, reject) => {
        if (!client.connected) {
          reject(new Error(`mqtt_disconnected: cannot publish to ${topic}`));
          return;
        }
        // QoS 1: a command lost to a dropped packet must be retried, not silently gone.
        client.publish(topic, JSON.stringify(payload), { qos: 1 }, (err) => {
          if (err) reject(new Error(`mqtt_publish_failed: ${topic}: ${err.message}`));
          else resolve();
        });
      });
    },
  };
}

/** Connect to a broker. Resolves once connected, rejects if the first attempt fails. */
export function connect(url: string, clientId: string): Promise<MqttLike> {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(url, { clientId, reconnectPeriod: 2_000, connectTimeout: 8_000 });
    const onError = (err: Error) => {
      c.removeListener("connect", onConnect);
      reject(new Error(`mqtt_connect_failed: ${url}: ${err.message}`));
    };
    const onConnect = () => {
      c.removeListener("error", onError);
      resolve(c as unknown as MqttLike);
    };
    c.once("connect", onConnect);
    c.once("error", onError);
  });
}
