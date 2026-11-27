// Continuous verbs — orders that are not finished when the aircraft arrive.
//
// `orbit` and `follow` describe an ongoing behaviour, but a waypoint-tier autopilot only
// accepts "fly to this point". The runtime bridges the two by re-issuing setpoints on a
// tick; this file is the pure half of that, so the setpoint for any moment is a function
// of the order and the world, testable without a clock or a broker.
//
//   orbit  → orbitStep(): each unit's slot advances around the ring at a fixed ground
//            speed, from the phase it started at. Spacing on the ring never changes,
//            because every slot advances by the same angle.
//   follow → plan() again, against the current world. The station moves with the leader.

import type { Command, UnitTarget } from "./command.js";
import { getBearing, movePoint } from "./geodesy.js";
import type { LatLng, UnitId } from "./types.js";

export type ContinuousCommand = Extract<Command, { verb: "orbit" | "follow" }>;

export function isContinuous(command: Command): command is ContinuousCommand {
  return command.verb === "orbit" || command.verb === "follow";
}

/** Ground speed around the ring. Slow enough that a quad holds the circle without overshoot. */
export const ORBIT_SPEED_MPS = 5;

/**
 * How far ahead of its slot each unit is aimed. A setpoint exactly on the slot would make
 * the autopilot decelerate into every update and orbit in a series of stops; aiming a
 * little ahead keeps it moving at roughly the slot's own speed.
 */
export const ORBIT_LOOKAHEAD_S = 2;

/** Cap on angular rate, so a tiny radius does not become a spin. */
const MAX_ORBIT_DEG_PER_S = 30;

/** Each unit's starting bearing from the centre, read off the targets plan() produced. */
export function orbitPhases(targets: readonly UnitTarget[], around: LatLng): Map<UnitId, number> {
  const out = new Map<UnitId, number>();
  for (const t of targets) {
    if (t.at) out.set(t.unitId, getBearing(around.lat, around.lng, t.at.lat, t.at.lng));
  }
  return out;
}

/** Degrees per second around a ring of this radius at `speedMps`. Clockwise is positive. */
export function orbitRateDegPerS(radiusM: number, speedMps = ORBIT_SPEED_MPS): number {
  if (radiusM <= 0) return 0;
  return Math.min((speedMps / radiusM) * (180 / Math.PI), MAX_ORBIT_DEG_PER_S);
}

/**
 * Setpoints for an orbit `elapsedMs` after the units started circling.
 *
 * Clockwise seen from above, facing the centre — the sensor convention plan() already
 * uses for the initial ring.
 */
export function orbitStep(
  command: Extract<Command, { verb: "orbit" }>,
  phases: ReadonlyMap<UnitId, number>,
  elapsedMs: number,
  speedMps = ORBIT_SPEED_MPS,
): UnitTarget[] {
  const rate = orbitRateDegPerS(command.radius, speedMps);
  const advance = rate * (elapsedMs / 1000 + ORBIT_LOOKAHEAD_S);
  const out: UnitTarget[] = [];
  for (const id of command.units) {
    const phase = phases.get(id);
    if (phase == null) continue;
    const bearing = (phase + advance) % 360;
    const [lat, lng] = movePoint(command.around.lat, command.around.lng, bearing, command.radius);
    out.push({
      unitId: id,
      at: { lat, lng },
      altRelM: null,
      facingDeg: getBearing(lat, lng, command.around.lat, command.around.lng),
    });
  }
  return out;
}
