// Formation shape → slot coordinates. This is the function that makes the LLM's
// symbolic output ("wedge") into geometry, and it is the reason the model never needs
// to emit a coordinate. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.
//
// Convention: index 0 is the leader / front. Bearing is the direction the formation
// faces; slots extend behind it. All shapes are generated in a north-facing local
// frame (north = along-track, east = cross-track) and then rotated by bearing.

import { offsetMeters } from "./geodesy.js";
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
  const s = spacingM;
  const out: Array<[number, number]> = [];

  const rad = (bearingDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  /** Place a slot given along-track (north) and cross-track (east) offsets in the
   *  formation's own frame, rotated into world frame by bearing. */
  const place = (northM: number, eastM: number): [number, number] =>
    offsetMeters(centerLat, centerLng, northM * cos - eastM * sin, northM * sin + eastM * cos);

  switch (formation) {
    case "column": {
      for (let i = 0; i < count; i++) out.push(place(-i * s, 0));
      return out;
    }

    case "sweep": {
      for (let i = 0; i < count; i++) out.push(place(0, (i - (count - 1) / 2) * s));
      return out;
    }

    case "v": {
      out.push(place(0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(place(-row * s, side * row * s * 0.8));
      }
      return out;
    }

    case "wedge": {
      out.push(place(0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(place(-row * s * 0.9, side * row * s * 0.6));
      }
      return out;
    }

    case "echelon_left": {
      for (let i = 0; i < count; i++) out.push(place(-i * s * 0.7, -i * s * 0.7));
      return out;
    }

    case "echelon_right": {
      for (let i = 0; i < count; i++) out.push(place(-i * s * 0.7, i * s * 0.7));
      return out;
    }

    case "square": {
      const side = Math.ceil(Math.sqrt(count));
      for (let i = 0; i < count; i++) {
        const row = Math.floor(i / side);
        const col = i % side;
        out.push(place(-row * s + ((side - 1) * s) / 2, (col - (side - 1) / 2) * s));
      }
      return out;
    }

    case "scattered": {
      // Golden-angle spiral with a seeded radius jitter. Deterministic in `scatterSeed`.
      for (let i = 0; i < count; i++) {
        const angle = ((scatterSeed + i * 137.5) % 360) * (Math.PI / 180);
        const r = s * (0.5 + ((scatterSeed + i * 73) % 50) / 50);
        out.push(place(Math.cos(angle) * r, Math.sin(angle) * r));
      }
      return out;
    }
  }
}
