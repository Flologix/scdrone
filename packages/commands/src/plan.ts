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
import { clampSpacingForVehicle, DEFAULT_SPACING_M } from "./formationGeometry.js";
import { formationOffsets } from "./formationOffsets.js";
import { bodyToENU, frameAt, fromENU } from "./frame.js";
import { getBearing, movePoint } from "./geodesy.js";
import { assignSlotIndices } from "./slots.js";
import { startSurvey, surveyTargets } from "./survey.js";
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

/** Below this horizontal speed a leader's velocity says nothing reliable about its course. */
const FOLLOW_COURSE_MIN_MPS = 1;

/**
 * Station-keeping slots behind a leader: a wedge with the leader at its apex.
 *
 * Followers never target the leader's own position. The predecessor did, which flew a
 * single follower straight into the aircraft it was following, and put two followers on
 * one point. The wedge is the same shape `form_up` uses, so the spacing rules that hold
 * for a formation hold here too.
 *
 * The wedge faces the leader's course when it is moving. A hovering leader has no course,
 * so the wedge faces from the followers toward it instead — they stay on the side they are
 * already on rather than swinging around to some fixed bearing.
 */
function followStation(followers: readonly Unit[], leader: Unit): UnitTarget[] {
  const anchor = requirePosition(leader);
  const positions = followers.map(requirePosition);
  const v = leader.velocity;
  const course = Math.hypot(v.e, v.n) >= FOLLOW_COURSE_MIN_MPS
    ? (Math.atan2(v.e, v.n) * 180 / Math.PI + 360) % 360
    : (() => {
        const from = centroidOf(positions);
        return getBearing(from.lat, from.lng, anchor.lat, anchor.lng);
      })();

  const frame = frameAt({ lat: anchor.lat, lng: anchor.lng, altM: 0 });
  // Slot 0 is the apex, which is the leader's; followers take the rest.
  const slots = formationOffsets("wedge", followers.length + 1, spacingFor([leader, ...followers]))
    .slice(1)
    .map((body) => fromENU(frame, bodyToENU(course, body)));
  const idx = assignSlotIndices(positions, slots.map((g) => ({ lat: g.lat, lng: g.lng })));

  return followers.map((u, i) => {
    const slot = slots[idx[i]!]!;
    return {
      unitId: u.id,
      at: { lat: slot.lat, lng: slot.lng },
      // Match the leader's altitude once it is flying. A leader still on the ground would
      // command the followers down to it, which is a landing nobody asked for.
      altRelM: leader.altRelM >= FOLLOW_MIN_LEADER_ALT_M ? leader.altRelM : null,
      facingDeg: course,
    };
  });
}

/** A leader below this is treated as on the ground for altitude matching. */
const FOLLOW_MIN_LEADER_ALT_M = 3;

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

    case "move": {
      // The same rigid translation as goto, but the destination is derived from a bearing
      // and a distance rather than supplied as a coordinate. Rule 2 in practice: the
      // caller states intent, this computes geometry.
      const positions = units.map(requirePosition);
      const from = centroidOf(positions);
      const [toLat, toLng] = movePoint(from.lat, from.lng, command.bearingDeg, command.distanceM);
      const dLat = toLat - from.lat;
      const dLng = toLng - from.lng;
      return units.map((u, i) => ({
        unitId: u.id,
        at: { lat: positions[i]!.lat + dLat, lng: positions[i]!.lng + dLng },
        altRelM: command.alt ?? null,
        // Face the direction of travel. A zero-distance move has no direction, so leave
        // the heading alone rather than snapping it to due north.
        facingDeg: command.distanceM > 0 ? command.bearingDeg : null,
      }));
    }

    case "form_up": {
      const positioned = units.map((u) => {
        const p = requirePosition(u);
        return { id: u.id, lat: p.lat, lng: p.lng };
      });
      const from = centroidOf(positioned.map((p) => ({ lat: p.lat, lng: p.lng })));
      const center = command.at ?? from;
      // Bearing is derived, never supplied: the formation faces the way it is
      // travelling, or north when forming up in place.
      const facing = command.at ? getBearing(from.lat, from.lng, command.at.lat, command.at.lng) : 0;

      // Build the shape in the body frame, rotate it by the heading, and anchor it at
      // the formation centre. Altitude falls out of the same maths — a formation with a
      // vertical component needs no special handling here.
      const frame = frameAt({ lat: center.lat, lng: center.lng, altM: 0 });
      const slots = formationOffsets(command.shape, units.length, spacingFor(units), units.length)
        .map((body) => fromENU(frame, bodyToENU(facing, body)));

      // Assign by INDEX, not by matching ground positions. A vertical formation puts
      // several slots on the same lat/lng — `stack` puts all of them there — so keying
      // slots by their ground position would collapse them into one.
      const idx = assignSlotIndices(
        positioned,
        slots.map((g) => ({ lat: g.lat, lng: g.lng })),
      );

      // Whether this shape has any vertical extent at all. Decided once for the whole
      // formation: a level shape leaves altitude untouched, a vertical one commands
      // every unit explicitly — including the one whose offset happens to be zero.
      const hasVertical = slots.some((g) => g.altM !== 0);

      return units.map((u, i) => {
        const j = idx[i]!;
        // A unit with no slot keeps its current position (more units than slots).
        const slot = j >= 0 ? slots[j]! : null;
        const p = positioned[i]!;
        return {
          unitId: u.id,
          at: slot ? { lat: slot.lat, lng: slot.lng } : { lat: p.lat, lng: p.lng },
          // Layers are measured from the group's current altitude, so a stack climbs
          // above where the units already are rather than from the ground.
          altRelM: hasVertical && slot ? u.altRelM + slot.altM : null,
          facingDeg: facing,
        };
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
      return followStation(units, unitsById(world, [command.target])[0]!);
    }

    case "survey":
      // Where each unit starts: the near end of its strip's first lane.
      return surveyTargets(startSurvey(command, world), world);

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
