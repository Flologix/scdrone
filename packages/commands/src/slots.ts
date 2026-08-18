// Assigning units to formation slots. Ported from
// FLAI_GCS_Version/frontend/src/lib/map/formUpTargets.ts.

import { hungarian } from "./hungarian.js";
import type { LatLng, UnitId } from "./types.js";

/** A unit with a known current position. */
export type PositionedUnit = { id: UnitId } & LatLng;

/**
 * Planar distance in a local equirectangular projection. Relative-only — used purely to
 * rank candidate pairings, never reported.
 *
 * MUST be true distance, never squared distance. The non-crossing guarantee below rests
 * on the triangle inequality, which holds for a metric but not for its square:
 * minimising a sum of SQUARED distances is equivalent to maximising a sum of dot
 * products, which is a different optimum and readily produces crossing assignments.
 * Measured over 2000 random configurations: squared cost produced 592 crossings, true
 * distance produced none. The `sqrt` is not optional.
 */
function planarDistance(a: LatLng, b: LatLng): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dy = a.lat - b.lat;
  const dx = (a.lng - b.lng) * k;
  return Math.sqrt(dy * dy + dx * dx);
}

/**
 * Min-sum assignment of units → slots. Returns `out[i] = j` meaning unit `i` takes slot
 * `j`, or `-1` when unit `i` gets no slot (only when units outnumber slots).
 *
 * Min-sum rather than greedy-nearest because in 2D Euclidean space the min-sum solution
 * is provably non-crossing: units transitioning between formations never fly through
 * each other. Greedy does not guarantee this.
 */
export function assignSlotIndices(
  units: readonly LatLng[],
  slots: readonly LatLng[],
): number[] {
  const n = units.length;
  const m = slots.length;
  if (n === 0) return [];
  if (m === 0) return new Array<number>(n).fill(-1);

  // Build the real cost matrix and track its maximum, so padding columns can be priced
  // strictly above any real pairing. The solver then only takes a pad column when it is
  // forced to — i.e. when there are more units than slots.
  let maxReal = 0;
  const real: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const c = planarDistance(units[i]!, slots[j]!);
      real[i]![j] = c;
      if (c > maxReal) maxReal = c;
    }
  }

  const cols = Math.max(n, m);
  const pad = maxReal + 1e9;
  const cost: number[][] = Array.from({ length: n }, (_, i) => {
    const row = new Array<number>(cols);
    for (let j = 0; j < m; j++) row[j] = real[i]![j]!;
    for (let j = m; j < cols; j++) row[j] = pad;
    return row;
  });

  return hungarian(cost).map((j) => (j >= 0 && j < m ? j : -1));
}

/**
 * Assign units to slots and return each unit's resulting position. One entry per input
 * unit, in input order. Units that get no slot keep their current position.
 */
export function assignNearestSlots(
  units: readonly PositionedUnit[],
  slots: readonly LatLng[],
): PositionedUnit[] {
  const idx = assignSlotIndices(units, slots);
  return units.map((u, i) => {
    const j = idx[i]!;
    const slot = j >= 0 ? slots[j] : undefined;
    return slot ? { id: u.id, lat: slot.lat, lng: slot.lng } : { id: u.id, lat: u.lat, lng: u.lng };
  });
}
