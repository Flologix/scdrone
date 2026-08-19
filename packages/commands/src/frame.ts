// A local East-North-Up tangent frame anchored at a geodetic point.
//
// This is the only module where the sphere meets the vectors. Positions enter as
// lat/lng/alt, become metres in a flat local frame, and leave the same way. Everything
// between is linear algebra — which is the entire reason the frame exists: rotations
// compose, offsets add, and separations are vector norms.
//
// The linearisation costs accuracy that grows with distance from the origin. Anchoring
// a frame per-operation at the relevant centroid keeps that distance small: at
// formation scale the error is under 5 cm, and it is still under 0.5 m at 5 km. Both
// are pinned by tests.

import type { LatLng, Meters } from "./types.js";
import { vec3, type Vec3 } from "./vec3.js";

const EARTH_RADIUS_M = 6_371_000;
const DEG = Math.PI / 180;

/** A geodetic point with an optional altitude. `altM` is metres, matching telemetry. */
export type Geo = LatLng & { altM?: Meters };

export type Frame = {
  origin: LatLng & { altM: Meters };
  /** Metres per degree of latitude. Constant on a sphere. */
  readonly mPerDegLat: number;
  /** Metres per degree of longitude at this latitude — shrinks toward the poles. */
  readonly mPerDegLng: number;
};

export function frameAt(origin: Geo): Frame {
  const mPerDegLat = EARTH_RADIUS_M * DEG;
  return {
    origin: { lat: origin.lat, lng: origin.lng, altM: origin.altM ?? 0 },
    mPerDegLat,
    mPerDegLng: mPerDegLat * Math.cos(origin.lat * DEG),
  };
}

/** Geodetic point → metres in the frame. */
export function toENU(frame: Frame, p: Geo): Vec3 {
  return vec3(
    (p.lng - frame.origin.lng) * frame.mPerDegLng,
    (p.lat - frame.origin.lat) * frame.mPerDegLat,
    (p.altM ?? frame.origin.altM) - frame.origin.altM,
  );
}

/** Metres in the frame → geodetic point. */
export function fromENU(frame: Frame, v: Vec3): LatLng & { altM: Meters } {
  return {
    lat: frame.origin.lat + v.n / frame.mPerDegLat,
    lng: frame.origin.lng + v.e / frame.mPerDegLng,
    altM: frame.origin.altM + v.u,
  };
}

/**
 * Rotate a body-frame offset into the ENU frame.
 *
 * Body axes: `e` = right (cross-track), `n` = forward (along-track), `u` = up. Yaw is a
 * compass bearing — 0 = north, 90 = east — so forward points along the heading.
 *
 * Only yaw is applied. Formations stay level, which is what multicopters actually do;
 * banking a formation as a rigid body is a fixed-wing concern and is not modelled here.
 *
 * This is bit-identical to the 2D rotation it replaces in formationGeometry.ts, which is
 * what lets that module's existing tests act as a regression net for the vector rewrite.
 */
export function bodyToENU(yawDeg: number, body: Vec3): Vec3 {
  const rad = yawDeg * DEG;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Forward (body n) maps to (sin, cos) in ENU; right (body e) maps to (cos, -sin).
  return vec3(body.n * sin + body.e * cos, body.n * cos - body.e * sin, body.u);
}
