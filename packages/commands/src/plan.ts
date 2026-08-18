// plan() — resolve a Command into per-unit targets.
//
// This is the pure half of execution. It reads a world snapshot and returns where every
// unit should go; it performs no I/O, reads no clock, and generates no randomness. Two
// consequences the whole architecture leans on:
//
//   * It is the entire testable surface for formation correctness.
//   * The browser can call it to draw a ghost preview of exactly where units will land,
//     using the identical code the server will use to dispatch.

import type { Command, UnitTarget } from "./command.js";
import { clampSpacingForVehicle, DEFAULT_SPACING_M, getFormationPositions } from "./formationGeometry.js";
import { getBearing, movePoint } from "./geodesy.js";
import { assignNearestSlots } from "./slots.js";
import type { LatLng } from "./types.js";
import { centroidOf, unitsById, type Unit, type WorldState } from "./world.js";

/** A unit's position, or a thrown error naming it. Commands cannot act on a unit we cannot locate. */
function requirePosition(unit: Unit): LatLng {
  if (!unit.position) throw new Error(`no_position: ${unit.id}`);
  return unit.position;
}

/** The tightest spacing legal for every vehicle class present in the group. */
function spacingFor(units: readonly Unit[]): number {
  let spacing = DEFAULT_SPACING_M;
  for (const u of units) spacing = clampSpacingForVehicle(spacing, u.vehicleClass);
  return spacing;
}

/** A target that holds station where the unit already is. */
const hold = (unit: Unit, altRelM: number | null): UnitTarget => ({
  unitId: unit.id,
  at: requirePosition(unit),
  altRelM,
  facingDeg: null,
});

export function plan(command: Command, world: WorldState): UnitTarget[] {
  const units = unitsById(world, command.units);
  if (units.length === 0) return [];

  switch (command.verb) {
    case "goto": {
      // Translate the whole group by the centroid→destination delta, preserving the
      // arrangement the operator can already see on screen. Rearranging on a plain move
      // is surprising; form_up is the verb that rearranges.
      const positions = units.map(requirePosition);
      const from = centroidOf(positions);
      const dLat = command.at.lat - from.lat;
      const dLng = command.at.lng - from.lng;
      const facing = getBearing(from.lat, from.lng, command.at.lat, command.at.lng);
      return units.map((u, i) => ({
        unitId: u.id,
        at: { lat: positions[i]!.lat + dLat, lng: positions[i]!.lng + dLng },
        altRelM: command.alt ?? null,
        facingDeg: facing,
      }));
    }

    case "form_up": {
      const positioned = units.map((u) => {
        const p = requirePosition(u);
        return { id: u.id, lat: p.lat, lng: p.lng };
      });
      const from = centroidOf(positioned.map((p) => ({ lat: p.lat, lng: p.lng })));
      const center = command.at ?? from;
      // Bearing is derived, never supplied: the formation faces the way it is travelling,
      // or north when forming up in place.
      const facing = command.at ? getBearing(from.lat, from.lng, command.at.lat, command.at.lng) : 0;
      const slots = getFormationPositions(
        center.lat,
        center.lng,
        command.shape,
        units.length,
        facing,
        spacingFor(units),
        // Seeded from the unit count so "scattered" is stable for a given group size
        // without reading a clock or a random source.
        units.length,
      ).map(([lat, lng]) => ({ lat, lng }));
      const assigned = assignNearestSlots(positioned, slots);
      const byId = new Map(assigned.map((a) => [a.id, a]));
      return units.map((u) => {
        const a = byId.get(u.id)!;
        return { unitId: u.id, at: { lat: a.lat, lng: a.lng }, altRelM: null, facingDeg: facing };
      });
    }

    case "takeoff":
      return units.map((u) => hold(u, command.alt));

    case "land":
      return units.map((u) => hold(u, 0));

    case "halt":
      return units.map((u) => hold(u, null));

    case "orbit": {
      // Spread units evenly around the ring so they do not stack on one bearing.
      const step = 360 / units.length;
      return units.map((u, i) => {
        const bearing = i * step;
        const [lat, lng] = movePoint(command.around.lat, command.around.lng, bearing, command.radius);
        return {
          unitId: u.id,
          at: { lat, lng },
          altRelM: null,
          // Sensors point at whatever is being orbited.
          facingDeg: getBearing(lat, lng, command.around.lat, command.around.lng),
        };
      });
    }

    case "follow": {
      if (command.units.includes(command.target)) {
        throw new Error(`self_follow: ${command.target} cannot follow itself`);
      }
      const [target] = unitsById(world, [command.target]);
      const at = requirePosition(target!);
      return units.map((u) => ({ unitId: u.id, at, altRelM: null, facingDeg: null }));
    }

    case "look_at": {
      // Pure sensor command: `at: null` means "do not move".
      return units.map((u) => {
        const p = requirePosition(u);
        return {
          unitId: u.id,
          at: null,
          altRelM: null,
          facingDeg: getBearing(p.lat, p.lng, command.at.lat, command.at.lng),
        };
      });
    }
  }
}
