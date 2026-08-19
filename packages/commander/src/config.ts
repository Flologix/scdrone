// The one place the commander reads environment variables.
//
// It delegates to the runtime's readConfig for everything shared — database, broker,
// topic prefixes, and above all the safety envelope. The commander deliberately does not
// get its own envelope: two sources of truth for the altitude ceiling is exactly the
// class of bug the single-executor rule exists to prevent.

import { readConfig, type Config } from "@scdrone/runtime";

export type LlmConfig = {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** Sent as a bearer token when present. vLLM does not require one; cloud gateways do. */
  apiKey: string | null;
};

export type CommanderConfig = {
  port: number;
  token: string;
  llm: LlmConfig;
  runtime: Config;
};

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`config: ${key} is required`);
  return v;
}

function port(env: Env): number {
  const raw = env.SCDRONE_COMMANDER_PORT?.trim();
  if (!raw) return 8710;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`config: SCDRONE_COMMANDER_PORT must be a port number, got "${raw}"`);
  }
  return n;
}

export function readCommanderConfig(env: Env = process.env): CommanderConfig {
  const timeoutRaw = env.SCDRONE_LLM_TIMEOUT_MS?.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 60_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`config: SCDRONE_LLM_TIMEOUT_MS must be a positive number, got "${timeoutRaw}"`);
  }

  return {
    port: port(env),
    // No default. An unguarded control port on localhost is still unguarded: any page in
    // any browser on this machine could otherwise delegate a fleet.
    token: required(env, "SCDRONE_COMMANDER_TOKEN"),
    llm: {
      baseUrl: required(env, "SCDRONE_LLM_BASE_URL").replace(/\/+$/, ""),
      model: required(env, "SCDRONE_LLM_MODEL"),
      timeoutMs,
      apiKey: env.SCDRONE_LLM_API_KEY?.trim() || null,
    },
    runtime: readConfig(env),
  };
}
