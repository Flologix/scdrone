// Formation shape → slot coordinates. This is the function that makes the LLM's
// symbolic output ("wedge") into geometry, and it is the reason the model never needs
// to emit a coordinate. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.
//
// Convention: index 0 is the leader / front. Bearing is the direction the formation
// faces; slots extend behind it. All shapes are generated in a north-facing local
// frame (north = along-track, east = cross-track) and then rotated by bearing.

import { bodyToENU, frameAt, fromENU } from "./frame.js";
import { formationOffsets } from "./formationOffsets.js";
import type { FormationId } from "./formations.js";

export const DEFAULT_SPACING_M = 20;

export type VehicleClass = "multicopter" | "rover" | "fixed_wing";

/** Minimum sane spacing per vehicle class. Fixed-wing needs a far wider envelope. */
export const VEHICLE_MIN_SPACING_M: Record<VehicleClass, number> = {
  multicopter: 3,
  rover: 3,
  fixed_wing: 50,
};

/** Raise a requested spacing to the floor for the given vehicle class. */
export function clampSpacingForVehicle(spacingM: number, vehicleClass: VehicleClass): number {
  return Math.max(spacingM, VEHICLE_MIN_SPACING_M[vehicleClass]);
}

/**
 * Slot coordinates for `count` units in `formation`, centred on (centerLat, centerLng).
 *
 * `scatterSeed` is required to be explicit for the "scattered" formation so this
 * function stays pure — a caller following a path passes the same seed on every tick
 * so the jitter does not reshuffle underneath the units.
 */
export function getFormationPositions(
  centerLat: number,
  centerLng: number,
  formation: FormationId,
  count: number,
  bearingDeg = 0,
  spacingM: number = DEFAULT_SPACING_M,
  scatterSeed = 0,
): Array<[number, number]> {
  if (count <= 0) return [];

  // 2D view of the 3D model: project the offsets into a frame at the formation centre
  // and drop altitude. Retained because a lot of surface only wants ground positions,
  // and because its tests are the regression net for the vector refactor.
  const frame = frameAt({ lat: centerLat, lng: centerLng });
  return formationOffsets(formation, count, spacingM, scatterSeed).map((body) => {
    const g = fromENU(frame, bodyToENU(bearingDeg, body));
    return [g.lat, g.lng] as [number, number];
  });
}
