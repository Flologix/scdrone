// Where an aircraft may come down. LAND is a mode change — the aircraft descends straight
// down from wherever it is — so the only question is what is underneath it.
//
// An aircraft is blocked from landing in place by any other aircraft within the spacing
// floor horizontally that is below it (parked, or lower in a stack): descending would put
// it on top of that one. Aircraft above it are not its problem — they are blocked by it.
// At equal altitude the lower id goes first, so two aircraft side by side never both
// decide the other must move.
//
// A blocked aircraft has to move clear first. clearLandingSpot() finds the nearest point
// that is unblocked and that a goto may legally reach, trying rings outward so the detour
// is as short as the geometry allows.

import { targetViolations, type Envelope } from "./envelope.js";
import { distanceMeters, movePoint } from "./geodesy.js";
import type { LatLng, UnitId } from "./types.js";
import type { WorldState } from "./world.js";

/** Rings tried around a blocked aircraft, in multiples of the spacing floor. */
const RINGS = [1.5, 3, 6];
const BEARINGS = 16;

/** Ids of the aircraft that `unitId` would descend onto if it landed where `at` is. */
export function landingBlockers(unitId: UnitId, world: WorldState, minSpacingM: number, at?: LatLng): UnitId[] {
  const me = world.units.find((u) => u.id === unitId);
  const here = at ?? me?.position;
  if (!me || !here) return [];
  return world.units
    .filter((o) => o.id !== unitId && o.position)
    .filter((o) => o.altRelM < me.altRelM || (o.altRelM === me.altRelM && o.id < me.id))
    .filter((o) => distanceMeters(here.lat, here.lng, o.position!.lat, o.position!.lng) < minSpacingM)
    .map((o) => o.id);
}

/**
 * The nearest point `unitId` can fly to at its current altitude and land at, or null when
 * none is within reach. Each candidate must be clear underneath and a legal goto target
 * (geofence, ceiling, spacing from everything else at the aircraft's altitude).
 */
export function clearLandingSpot(unitId: UnitId, envelope: Envelope, world: WorldState): LatLng | null {
  const me = world.units.find((u) => u.id === unitId);
  if (!me?.position) return null;
  for (const ring of RINGS) {
    for (let i = 0; i < BEARINGS; i++) {
      const [lat, lng] = movePoint(me.position.lat, me.position.lng, (360 / BEARINGS) * i, ring * envelope.minSpacingM);
      const at = { lat, lng };
      if (landingBlockers(unitId, world, envelope.minSpacingM, at).length > 0) continue;
      const transit = targetViolations([{ unitId, at, altRelM: me.altRelM, facingDeg: null }], envelope, world, [unitId]);
      if (transit.length === 0) return at;
    }
  }
  return null;
}
