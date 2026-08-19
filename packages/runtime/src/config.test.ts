import { describe, expect, test } from "vitest";
import { readConfig } from "./config.js";

const base = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:5433/scdrone",
  MQTT_URL: "mqtt://127.0.0.1:1884",
};

describe("readConfig", () => {
  test("reads a complete environment", () => {
    const c = readConfig({
      ...base,
      MQTT_COMMAND_PREFIX: "gcs/commands",
      MQTT_TELEMETRY_PREFIX: "telemetry/drone",
      SCDRONE_HOME_LAT: "-35.363262",
      SCDRONE_HOME_LNG: "149.165237",
      SCDRONE_ALT_CEILING_M: "90",
      SCDRONE_GEOFENCE_RADIUS_M: "500",
    });
    expect(c.databaseUrl).toBe(base.DATABASE_URL);
    expect(c.mqttUrl).toBe(base.MQTT_URL);
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.envelope.altCeilingM).toBe(90);
    expect(c.envelope.geofenceRadiusM).toBe(500);
    expect(c.envelope.home.lat).toBeCloseTo(-35.363262, 6);
  });

  test("applies defaults for optional values", () => {
    const c = readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75" });
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.telemetryPrefix).toBe("telemetry/drone");
    expect(c.envelope.altCeilingM).toBe(120);
    expect(c.envelope.minSpacingM).toBe(5);
    expect(c.envelope.batteryReservePct).toBe(20);
  });

  test("strips a trailing slash from topic prefixes", () => {
    const c = readConfig({
      ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75",
      MQTT_COMMAND_PREFIX: "gcs/commands/", MQTT_TELEMETRY_PREFIX: "telemetry/drone/",
    });
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.telemetryPrefix).toBe("telemetry/drone");
  });

  test("throws naming the missing variable", () => {
    expect(() => readConfig({ MQTT_URL: base.MQTT_URL })).toThrowError(/DATABASE_URL/);
    expect(() => readConfig({ DATABASE_URL: base.DATABASE_URL })).toThrowError(/MQTT_URL/);
  });

  test("throws when home is not set — the geofence has no meaning without it", () => {
    expect(() => readConfig(base)).toThrowError(/SCDRONE_HOME_LAT/);
  });

  test("throws on a non-numeric numeric setting rather than silently defaulting", () => {
    expect(() =>
      readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75", SCDRONE_ALT_CEILING_M: "high" }),
    ).toThrowError(/SCDRONE_ALT_CEILING_M/);
  });

  test("refuses a non-positive geofence radius", () => {
    expect(() =>
      readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75", SCDRONE_GEOFENCE_RADIUS_M: "0" }),
    ).toThrowError(/SCDRONE_GEOFENCE_RADIUS_M/);
  });
});
