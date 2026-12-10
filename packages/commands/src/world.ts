// The world model: what the planner knows about units at the moment a command is
// resolved. This is a snapshot value, not a live store — callers construct it from
// whatever their source of truth is (telemetry cache on the server, the render store in
// the browser) and pass it in. That is what lets `plan()` stay pure and run identically
// on both sides.

import type { VehicleClass } from "./formationGeometry.js";
import type { LatLng, Meters, UnitId } from "./types.js";
import type { PositionedUnit } from "./slots.js";
import type { Zone } from "./survey.js";
import type { Vec3 } from "./vec3.js";

/**
 * How a unit accepts orders.
 *
 * `waypoint` — a conventional autopilot. The platform resolves intent to coordinates.
 * `intent`   — the unit runs its own edge AI and accepts the listed verbs directly.
 *
 * Every unit today is `waypoint`. The distinction exists so that commands stay
 * intent-shaped on the wire and a future unit becomes a new branch, not a new protocol.
 */
export type UnitTier =
  | { tier: "waypoint" }
  | { tier: "intent"; verbs: readonly string[] };

export type Unit = {
  id: UnitId;
  name: string;
  vehicleClass: VehicleClass;
  tier: UnitTier;
  /** Last known position, or null if the unit has never reported one. */
  position: LatLng | null;
  /** Altitude above home in metres. */
  altRelM: Meters;
  /**
   * Velocity in metres per second, East-North-Up. Zero when the vehicle has not
   * reported it — which reads as "stationary", the conservative assumption for
   * conflict prediction since it never invents closure that is not there.
   */
  velocity: Vec3;
  batteryPct: number;
  armed: boolean;
  /** What it carries (roles.ts). Absent means unknown, which unlocks nothing. */
  loadout?: readonly string[];
  /** Epoch ms of the most recent telemetry. */
  lastTelemetryAt: number;
};

export type WorldState = {
  units: readonly Unit[];
  /** Named areas tasks can target. Absent where nothing needs them (most tests). */
  zones?: readonly Zone[];
  /** Epoch ms this snapshot represents. Injected rather than read from a clock. */
  nowMs: number;
};

/**
 * Look up units by id, preserving the caller's order.
 *
 * Throws on an unknown or duplicated id rather than silently dropping it: a command
 * naming a unit that does not exist is a bug in the caller — or a hallucinated id from
 * the model — and both need to surface loudly.
 */
export function unitsById(world: WorldState, ids: readonly UnitId[]): Unit[] {
  const index = new Map(world.units.map((u) => [u.id, u]));
  const seen = new Set<UnitId>();
  return ids.map((id) => {
    if (seen.has(id)) throw new Error(`duplicate_unit: ${id}`);
    seen.add(id);
    const unit = index.get(id);
    if (!unit) throw new Error(`unknown_unit: ${id}`);
    return unit;
  });
}

/** Narrow a unit list to those with a known position, flattened for the slot solver. */
export function positionedUnits(units: readonly Unit[]): PositionedUnit[] {
  const out: PositionedUnit[] = [];
  for (const u of units) {
    if (u.position) out.push({ id: u.id, lat: u.position.lat, lng: u.position.lng });
  }
  return out;
}

/** Arithmetic mean position. Adequate at formation scale; not a spherical centroid. */
export function centroidOf(points: readonly LatLng[]): LatLng {
  if (points.length === 0) throw new Error("empty_centroid: no points to average");
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    lat += p.lat;
    lng += p.lng;
  }
  return { lat: lat / points.length, lng: lng / points.length };
}
