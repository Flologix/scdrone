// The one place in the runtime that reads environment variables. Everything else takes
// a Config. That keeps the rest of the package testable without touching process.env,
// and makes a misconfiguration fail once, loudly, at startup.

import type { Envelope } from "@scdrone/commands";

export type Config = {
  databaseUrl: string;
  mqttUrl: string;
  commandPrefix: string;
  telemetryPrefix: string;
  envelope: Envelope;
};

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`config: ${key} is required`);
  return v;
}

/** Parse a numeric setting. Throws rather than defaulting — a typo in a safety limit
 *  must not silently fall back to a value the operator did not choose. */
function requiredNum(env: Env, key: string): number {
  const raw = required(env, key);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`config: ${key} must be a number, got "${raw}"`);
  return n;
}

function optionalNum(env: Env, key: string, fallback: number, positive = false): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`config: ${key} must be a number, got "${raw}"`);
  if (positive && n <= 0) throw new Error(`config: ${key} must be greater than 0, got ${n}`);
  return n;
}

const stripSlash = (s: string): string => s.replace(/\/+$/, "");

export function readConfig(env: Env = process.env): Config {
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    mqttUrl: required(env, "MQTT_URL"),
    commandPrefix: stripSlash(env.MQTT_COMMAND_PREFIX?.trim() || "gcs/commands"),
    telemetryPrefix: stripSlash(env.MQTT_TELEMETRY_PREFIX?.trim() || "telemetry/drone"),
    envelope: {
      home: { lat: requiredNum(env, "SCDRONE_HOME_LAT"), lng: requiredNum(env, "SCDRONE_HOME_LNG") },
      geofenceRadiusM: optionalNum(env, "SCDRONE_GEOFENCE_RADIUS_M", 1_000, true),
      altCeilingM: optionalNum(env, "SCDRONE_ALT_CEILING_M", 120),
      altFloorM: optionalNum(env, "SCDRONE_ALT_FLOOR_M", 0),
      minSpacingM: optionalNum(env, "SCDRONE_MIN_SPACING_M", 5),
      batteryReservePct: optionalNum(env, "SCDRONE_BATTERY_RESERVE_PCT", 20),
      batteryFloorPct: optionalNum(env, "SCDRONE_BATTERY_FLOOR_PCT", 5),
      maxUnitsPerAgent: optionalNum(env, "SCDRONE_MAX_UNITS_PER_AGENT", 12),
    },
  };
}
