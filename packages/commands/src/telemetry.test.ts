import { describe, expect, test } from "vitest";
import { parseTelemetry } from "./telemetry.js";

const full = {
  vehicle_id: "drone-1",
  vehicle_type: "multicopter",
  latitude: -35.363262,
  longitude: 149.165237,
  altitude: 584.2,
  relative_alt_m: 10.5,
  speed_m_s: 3.2,
  heading_deg: 91.4,
  battery_percent: 87,
  armed: true,
  mode_id: 4,
  mode: "GUIDED",
  ekf_ok: true,
};

describe("parseTelemetry", () => {
  test("reads a full bridge payload", () => {
    const s = parseTelemetry(JSON.stringify(full), 1_000)!;
    expect(s.lat).toBeCloseTo(-35.363262, 6);
    expect(s.lng).toBeCloseTo(149.165237, 6);
    expect(s.altRelM).toBe(10.5);
    expect(s.batteryPct).toBe(87);
    expect(s.headingDeg).toBe(91.4);
    expect(s.armed).toBe(true);
    expect(s.mode).toBe("GUIDED");
    expect(s.receivedAt).toBe(1_000);
  });

  test("accepts a minimal payload with only a position", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75 }), 1)!;
    expect(s.lat).toBe(45);
    expect(s.lng).toBe(-75);
    expect(s.altRelM).toBeNull();
    expect(s.batteryPct).toBeNull();
    expect(s.armed).toBe(false);
  });

  test("returns null when position is missing", () => {
    expect(parseTelemetry(JSON.stringify({ battery_percent: 50 }), 1)).toBeNull();
  });

  test("returns null on non-numeric coordinates", () => {
    expect(parseTelemetry(JSON.stringify({ latitude: "n/a", longitude: -75 }), 1)).toBeNull();
  });

  test("returns null on out-of-range coordinates", () => {
    expect(parseTelemetry(JSON.stringify({ latitude: 91, longitude: 0 }), 1)).toBeNull();
    expect(parseTelemetry(JSON.stringify({ latitude: 0, longitude: 181 }), 1)).toBeNull();
  });

  test("returns null on malformed JSON rather than throwing", () => {
    expect(parseTelemetry("{not json", 1)).toBeNull();
  });

  test("returns null on a JSON array", () => {
    expect(parseTelemetry("[1,2,3]", 1)).toBeNull();
  });

  test("accepts the MQTTX batch format — an array wrapper with one object", () => {
    // MQTTX and some sim tools publish [{...}] rather than {...}.
    const s = parseTelemetry(JSON.stringify([full]), 5)!;
    expect(s.lat).toBeCloseTo(-35.363262, 6);
    expect(s.receivedAt).toBe(5);
  });

  test("tolerates lat/lon aliases", () => {
    const s = parseTelemetry(JSON.stringify({ lat: 45, lon: -75 }), 1)!;
    expect(s.lat).toBe(45);
    expect(s.lng).toBe(-75);
  });

  test("clamps a battery percentage outside 0-100 to null", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, battery_percent: 240 }), 1)!;
    expect(s.batteryPct).toBeNull();
  });

  test("normalises heading into [0, 360)", () => {
    const a = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, heading_deg: 370 }), 1)!;
    const b = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, heading_deg: -10 }), 1)!;
    expect(a.headingDeg).toBeCloseTo(10, 6);
    expect(b.headingDeg).toBeCloseTo(350, 6);
  });
});

describe("velocity", () => {
  test("converts NED to ENU, flipping down into up", () => {
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 3, vel_e_m_s: 4, vel_d_m_s: -2 }),
      1,
    )!;
    // down = -2 means climbing at 2 m/s
    expect(s.velocityENU).toEqual({ e: 4, n: 3, u: 2 });
  });

  test("a descending vehicle has negative up", () => {
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 0, vel_e_m_s: 0, vel_d_m_s: 3 }),
      1,
    )!;
    expect(s.velocityENU!.u).toBe(-3);
  });

  test("treats a missing vertical component as level flight", () => {
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 3, vel_e_m_s: 4 }),
      1,
    )!;
    expect(s.velocityENU).toEqual({ e: 4, n: 3, u: 0 });
  });

  test("is null when the vehicle reports no horizontal velocity", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75 }), 1)!;
    expect(s.velocityENU).toBeNull();
  });

  test("a stationary vehicle reports zero, not null", () => {
    // Zero is a measurement; null means "not reported". The world snapshot treats them
    // the same, but the distinction matters for diagnosing a silent GPS.
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 0, vel_e_m_s: 0, vel_d_m_s: 0 }),
      1,
    )!;
    expect(s.velocityENU).toEqual({ e: 0, n: 0, u: 0 });
  });
});

describe("gps quality", () => {
  test("reads fix type and satellite count when the bridge reports them", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, gps_fix: 3, gps_sats: 11 }), 0);
    expect(s!.gpsFix).toBe(3);
    expect(s!.gpsSats).toBe(11);
  });

  test("leaves them null when absent, rather than claiming no fix", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75 }), 0);
    expect(s!.gpsFix).toBeNull();
    expect(s!.gpsSats).toBeNull();
  });
});

describe("pre-arm", () => {
  test("reads the autopilot's pre-arm verdict, null when unreported", () => {
    expect(parseTelemetry(JSON.stringify({ latitude: 1, longitude: 1, prearm_ok: false }), 0)!.prearmOk).toBe(false);
    expect(parseTelemetry(JSON.stringify({ latitude: 1, longitude: 1 }), 0)!.prearmOk).toBeNull();
  });
});
