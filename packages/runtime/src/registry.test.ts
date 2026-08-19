import { describe, expect, test } from "vitest";
import { commandTopic, rowToUnitRecord, telemetryTopic, type UnitRow } from "./registry.js";

const row: UnitRow = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "SITL-1",
  vehicle_class: "multicopter",
  tier: "waypoint",
  intent_verbs: [],
  sysid: 1,
};

describe("rowToUnitRecord", () => {
  test("maps a waypoint-tier row", () => {
    const r = rowToUnitRecord(row);
    expect(r.id).toBe(row.id);
    expect(r.name).toBe("SITL-1");
    expect(r.vehicleClass).toBe("multicopter");
    expect(r.sysid).toBe(1);
    expect(r.tier).toEqual({ tier: "waypoint" });
  });

  test("maps an intent-tier row, carrying its verb list", () => {
    const r = rowToUnitRecord({ ...row, tier: "intent", intent_verbs: ["goto", "orbit"] });
    expect(r.tier).toEqual({ tier: "intent", verbs: ["goto", "orbit"] });
  });

  test("an intent-tier row with no verbs is still intent-tier, with an empty list", () => {
    const r = rowToUnitRecord({ ...row, tier: "intent", intent_verbs: [] });
    expect(r.tier).toEqual({ tier: "intent", verbs: [] });
  });

  test("rejects an unknown tier rather than guessing", () => {
    expect(() => rowToUnitRecord({ ...row, tier: "psychic" as UnitRow["tier"] })).toThrowError(
      /unknown_tier: psychic/,
    );
  });

  test("rejects a non-positive sysid — MAVLink system ids start at 1", () => {
    expect(() => rowToUnitRecord({ ...row, sysid: 0 })).toThrowError(/invalid_sysid/);
  });
});

describe("topics", () => {
  test("builds a command topic from prefix, sysid and verb", () => {
    expect(commandTopic("gcs/commands", 1, "goto")).toBe("gcs/commands/drone/1/goto");
    expect(commandTopic("gcs/commands", 7, "takeoff")).toBe("gcs/commands/drone/7/takeoff");
  });

  test("builds a telemetry topic from prefix and sysid", () => {
    expect(telemetryTopic("telemetry/drone", 3)).toBe("telemetry/drone/3");
  });

  test("tolerates a prefix with a trailing slash", () => {
    expect(commandTopic("gcs/commands/", 1, "arm")).toBe("gcs/commands/drone/1/arm");
    expect(telemetryTopic("telemetry/drone/", 3)).toBe("telemetry/drone/3");
  });
});
