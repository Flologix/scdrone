import { describe, expect, test } from "vitest";
import { readCommanderConfig } from "./config.js";

const base = {
  DATABASE_URL: "postgres://scdrone:scdrone@127.0.0.1:5433/scdrone",
  MQTT_URL: "mqtt://127.0.0.1:1884",
  SCDRONE_HOME_LAT: "-35.363262",
  SCDRONE_HOME_LNG: "149.165237",
  SCDRONE_COMMANDER_TOKEN: "secret",
  SCDRONE_LLM_BASE_URL: "http://127.0.0.1:8009/v1",
  SCDRONE_LLM_MODEL: "Qwen/Qwen2.5-7B-Instruct-AWQ",
};

describe("readCommanderConfig", () => {
  test("reads the control port and token", () => {
    const c = readCommanderConfig({ ...base, SCDRONE_COMMANDER_PORT: "8710" });
    expect(c.port).toBe(8710);
    expect(c.token).toBe("secret");
  });

  test("defaults the port", () => {
    expect(readCommanderConfig(base).port).toBe(8710);
  });

  test("refuses to start without a token", () => {
    // An unguarded control port on localhost is still an unguarded control port: any
    // page in any browser on this machine could delegate a fleet.
    const { SCDRONE_COMMANDER_TOKEN: _drop, ...noToken } = base;
    expect(() => readCommanderConfig(noToken)).toThrowError(/SCDRONE_COMMANDER_TOKEN/);
  });

  test("carries the llm settings", () => {
    const c = readCommanderConfig(base);
    expect(c.llm.baseUrl).toBe("http://127.0.0.1:8009/v1");
    expect(c.llm.model).toBe("Qwen/Qwen2.5-7B-Instruct-AWQ");
    expect(c.llm.timeoutMs).toBe(60_000);
  });

  test("carries the runtime config through, so there is one envelope", () => {
    // The commander must not have its own idea of the safety envelope.
    const c = readCommanderConfig(base);
    expect(c.runtime.envelope.altCeilingM).toBe(120);
    expect(c.runtime.envelope.home).toEqual({ lat: -35.363262, lng: 149.165237 });
  });

  test("refuses a non-numeric port rather than defaulting", () => {
    expect(() => readCommanderConfig({ ...base, SCDRONE_COMMANDER_PORT: "eight" }))
      .toThrowError(/SCDRONE_COMMANDER_PORT/);
  });
});
