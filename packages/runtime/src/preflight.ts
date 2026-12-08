// Preflight: is an aircraft fit to be commanded? The go/no-go link-check.mjs prints,
// as a pure function, so an agent (the MCP `preflight` tool) gets the same verdict an
// operator does — decided by code from telemetry, not judged by the model.
//
// Every check carries its reason in words, because the answer to "no-go" is always
// "because what?", and the person or agent fixing it needs the what.

import { distanceMeters, type Envelope, type TelemetrySample } from "@scdrone/commands";

/** Telemetry older than this is not a live link. Matches link-check.mjs. */
export const PREFLIGHT_STALE_MS = 2_000;

export type PreflightCheck = { name: string; ok: boolean; detail: string };
export type Preflight = { go: boolean; checks: PreflightCheck[] };

export function preflight(sample: TelemetrySample | null, envelope: Envelope, nowMs: number): Preflight {
  if (!sample) {
    return { go: false, checks: [{ name: "telemetry", ok: false, detail: "no telemetry from this aircraft — check its connection" }] };
  }
  const age = nowMs - sample.receivedAt;
  const checks: PreflightCheck[] = [
    { name: "telemetry", ok: age < PREFLIGHT_STALE_MS, detail: age < PREFLIGHT_STALE_MS ? `live (${age} ms old)` : `stale — last heard ${(age / 1000).toFixed(1)} s ago` },
    { name: "gps", ok: (sample.gpsFix ?? 0) >= 3, detail: sample.gpsFix == null ? "GPS fix not reported" : `fix type ${sample.gpsFix}${sample.gpsFix >= 3 ? " (3D)" : " — needs 3 (3D) or better"}, ${sample.gpsSats ?? "?"} satellites` },
    { name: "ekf", ok: sample.ekfOk === true, detail: sample.ekfOk === true ? "has a global position" : sample.ekfOk == null ? "EKF status not reported" : "no position estimate yet" },
    // The autopilot's own verdict on arming, which knows things no check here can.
    { name: "prearm", ok: sample.prearmOk === true, detail: sample.prearmOk === true ? "autopilot pre-arm checks pass" : sample.prearmOk == null ? "pre-arm status not reported" : "autopilot pre-arm checks failing — it will refuse to arm" },
    {
      name: "battery",
      ok: sample.batteryPct != null && sample.batteryPct > envelope.batteryReservePct,
      detail: sample.batteryPct == null ? "battery not reported" : `${sample.batteryPct}% (reserve ${envelope.batteryReservePct}%)`,
    },
  ];
  const fromHome = distanceMeters(envelope.home.lat, envelope.home.lng, sample.lat, sample.lng);
  checks.push({
    name: "geofence",
    ok: fromHome <= envelope.geofenceRadiusM,
    detail: `${fromHome.toFixed(0)} m from home (fence ${envelope.geofenceRadiusM} m)`,
  });
  return { go: checks.every((c) => c.ok), checks };
}
