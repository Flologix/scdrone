// Bridge telemetry JSON → a typed sample. Pure: takes the raw payload and a
// caller-supplied timestamp, reads no clock.
//
// Every field except position is optional, because a vehicle that has a GPS fix but
// has not yet reported battery or heading is still a vehicle we can see and command.
// Position is the one thing without which a sample is useless, so its absence returns
// null rather than a half-populated record.
//
// Ported from FLAI_GCS_Version/frontend/src/lib/mqtt-telemetry.ts.

import type { VehicleClass } from "./formationGeometry.js";

export type TelemetrySample = {
  lat: number;
  lng: number;
  /** Metres above home, or null if the vehicle has not reported it. */
  altRelM: number | null;
  /** Metres above mean sea level, or null. */
  altMslM: number | null;
  speedMps: number | null;
  /** Velocity in m/s, East-North-Up. Null when the vehicle has not reported it. */
  velocityENU: { e: number; n: number; u: number } | null;
  /** Degrees, normalised to [0, 360). */
  headingDeg: number | null;
  batteryPct: number | null;
  armed: boolean;
  /** Flight-mode name, e.g. "GUIDED". */
  mode: string | null;
  ekfOk: boolean | null;
  /** MAVLink GPS_FIX_TYPE: 0-1 no fix, 2 2D, 3 3D, 4+ DGPS/RTK. Null if not reported. */
  gpsFix: number | null;
  gpsSats: number | null;
  /** The autopilot's pre-arm checks pass. Null when it does not report them. */
  prearmOk: boolean | null;
  /** Epoch ms, supplied by the caller. */
  receivedAt: number;
  /**
   * What kind of vehicle it says it is (from its HEARTBEAT's MAV_TYPE, via the bridge).
   * Optional and nullable: older bridges and other sources do not report it.
   */
  vehicleClass?: VehicleClass | null;
};

const VEHICLE_CLASSES: readonly VehicleClass[] = ["multicopter", "rover", "fixed_wing"];

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function pick(o: Record<string, unknown>, ...keys: string[]): number | null {
  for (const k of keys) {
    const n = num(o[k]);
    if (n != null) return n;
  }
  return null;
}

export function parseTelemetry(raw: string, receivedAt: number): TelemetrySample | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  // MQTTX and some sim tools wrap the payload in a single-element array.
  const obj = Array.isArray(parsed) ? parsed[0] : parsed;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;

  const lat = pick(o, "latitude", "lat");
  const lng = pick(o, "longitude", "lng", "lon");
  if (lat == null || lng == null) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  const battery = pick(o, "battery_percent", "batteryPct");
  const heading = pick(o, "heading_deg", "headingDeg");
  // `((h % 360) + 360) % 360` round-trips values already in [0, 360) through an
  // extra add-then-subtract, which loses precision to floating point (91.4 becomes
  // 91.39999999999998). Only apply the +360 correction when the first mod actually
  // came out negative.
  const normalizedHeading =
    heading == null ? null : heading % 360 < 0 ? (heading % 360) + 360 : heading % 360;

  // MAVLink GLOBAL_POSITION_INT reports NED — north, east, DOWN. The bridge publishes it
  // in that frame to stay faithful to the protocol; converting to ENU is this boundary's
  // job. Note the vertical axis flips: u = -down.
  const vn = pick(o, "vel_n_m_s");
  const ve = pick(o, "vel_e_m_s");
  const vd = pick(o, "vel_d_m_s");
  // `+ 0` collapses signed zero. Negating a reported `vel_d_m_s: 0` yields `-0`, which
  // is not Object.is-equal to `0` and so fails strict comparisons while being invisible
  // in output — the same trap `vec3()` guards against in @scdrone/commands. This path
  // builds the object directly and so has to guard it here too.
  const velocityENU =
    vn != null && ve != null ? { e: ve + 0, n: vn + 0, u: (vd != null ? -vd : 0) + 0 } : null;

  return {
    lat,
    lng,
    altRelM: pick(o, "relative_alt_m", "altRelM"),
    altMslM: pick(o, "altitude", "altMslM"),
    speedMps: pick(o, "speed_m_s", "speedMps"),
    velocityENU,
    headingDeg: normalizedHeading,
    // A percentage outside 0-100 is a sensor fault, not a reading. Null beats a
    // number the safety envelope would then act on.
    batteryPct: battery != null && battery >= 0 && battery <= 100 ? battery : null,
    armed: o.armed === true,
    mode: typeof o.mode === "string" ? o.mode : null,
    ekfOk: typeof o.ekf_ok === "boolean" ? o.ekf_ok : null,
    gpsFix: pick(o, "gps_fix", "gpsFix"),
    gpsSats: pick(o, "gps_sats", "gpsSats"),
    prearmOk: typeof o.prearm_ok === "boolean" ? o.prearm_ok : null,
    receivedAt,
    vehicleClass: VEHICLE_CLASSES.includes(o.vehicle_class as VehicleClass) ? (o.vehicle_class as VehicleClass) : null,
  };
}
