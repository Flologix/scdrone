// World-diff → events. Pure, so every edge condition is a table row rather than a
// twenty-minute SITL session.
//
// Everything here reports **transitions**, never states. "Battery is below reserve" is
// true on every tick for the rest of the flight; "battery just crossed below reserve" is
// true once. Waking an agent on the former would be a loop with a multi-second GPU turn
// in it.

import { distanceMeters, type AgentEvent, type LatLng, type UnitId, type WorldState } from "@scdrone/commands";

/** Inside this distance of its target, a unit has arrived. Wide enough for GPS scatter,
 *  narrow enough that "arrived" means it. */
export const ARRIVAL_RADIUS_M = 12;

/** Telemetry older than this is stale — visible to the operator, still recoverable. */
export const STALE_MS = 10_000;

/** Older than this and the unit is treated as lost. */
export const LOST_MS = 30_000;

export type DetectorEnvelope = { batteryReservePct: number };

/** Where each unit was last ordered to go, so arrival is measurable. */
export type OutstandingTargets = ReadonlyMap<UnitId, LatLng>;

const apart = (a: LatLng, b: LatLng) => distanceMeters(a.lat, a.lng, b.lat, b.lng);

export function detectEvents(
  before: WorldState | null,
  after: WorldState,
  envelope: DetectorEnvelope,
  targets: OutstandingTargets,
): AgentEvent[] {
  // On the first snapshot every condition looks like a transition. Reporting them would
  // wake every agent at startup over conditions that may be hours old.
  if (!before) return [];

  const prev = new Map(before.units.map((u) => [u.id, u]));

  const crossedBattery: UnitId[] = [];
  const arrived: UnitId[] = [];
  const stale: UnitId[] = [];
  const lost: UnitId[] = [];

  for (const unit of after.units) {
    const was = prev.get(unit.id);
    // A unit seen for the first time has no "before", so nothing about it is a transition.
    if (!was) continue;

    if (was.batteryPct >= envelope.batteryReservePct && unit.batteryPct < envelope.batteryReservePct) {
      crossedBattery.push(unit.id);
    }

    const target = targets.get(unit.id);
    if (target && unit.position && was.position) {
      const nowIn = apart(unit.position, target) <= ARRIVAL_RADIUS_M;
      const wasIn = apart(was.position, target) <= ARRIVAL_RADIUS_M;
      if (nowIn && !wasIn) arrived.push(unit.id);
    }

    const ageNow = after.nowMs - unit.lastTelemetryAt;
    const ageWas = before.nowMs - was.lastTelemetryAt;
    // Escalation, not accumulation: past the loss threshold it is lost, not also stale.
    if (ageNow > LOST_MS && ageWas <= LOST_MS) lost.push(unit.id);
    else if (ageNow > STALE_MS && ageWas <= STALE_MS) stale.push(unit.id);
  }

  const events: AgentEvent[] = [];
  if (arrived.length > 0) events.push({ kind: "arrived", units: arrived });
  if (crossedBattery.length > 0) events.push({ kind: "battery_below_reserve", units: crossedBattery });
  if (stale.length > 0) events.push({ kind: "telemetry_stale", units: stale });
  if (lost.length > 0) events.push({ kind: "unit_lost", units: lost });
  return events;
}
