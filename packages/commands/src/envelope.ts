// The policy envelope: the code that decides whether an order may be dispatched.
//
// This is deliberately code and not prompt text. A hallucinating model can propose an
// order that flies a unit through the ceiling; it cannot make one pass this function.
// Every order goes through here regardless of who issued it — pilot orders skip the
// approval queue but still hit hard limits.
//
// Concepts ported from FLAI_GCS_Version/frontend/src/lib/swarmSafety.ts.

import type { Command, Order, UnitTarget } from "./command.js";
import { distanceMeters } from "./geodesy.js";
import { plan } from "./plan.js";
import { startSurvey, surveyWaypoints } from "./survey.js";
import { unsupportedReason } from "./vehicles.js";
import type { LatLng, Meters, UnitId } from "./types.js";
import { unitsById, type WorldState } from "./world.js";

export type Envelope = {
  /** Reference point for the geofence — usually the launch site. */
  home: LatLng;
  geofenceRadiusM: Meters;
  altCeilingM: Meters;
  altFloorM: Meters;
  minSpacingM: Meters;
  /** Below this, a flight needs an operator to approve it. */
  batteryReservePct: number;
  /**
   * Below this, a flight is refused outright and cannot be approved.
   *
   * The reserve is an authority limit — "20% is low, do you still want to?" — and that is
   * the right shape for a judgement call. It is the wrong shape near zero, where the
   * approve button turns a crash into one click. Only `land` and `halt` remain available.
   * Set to 0 to disable, which should be a deliberate act.
   */
  batteryFloorPct: number;
  /** Cap on how many units one agent may command in a single order. Pilots are exempt. */
  maxUnitsPerAgent: number;
};

/**
 * Conservative civilian defaults. 120 m is the common small-UAS ceiling; 5 m spacing is
 * a working floor for multicopters given GPS noise and rotor wash.
 */
export const DEFAULT_ENVELOPE: Omit<Envelope, "home"> = {
  geofenceRadiusM: 1_000,
  altCeilingM: 120,
  altFloorM: 0,
  minSpacingM: 5,
  batteryReservePct: 20,
  batteryFloorPct: 5,
  maxUnitsPerAgent: 12,
};

export type Rule =
  | "alt_ceiling"
  | "alt_floor"
  | "geofence"
  | "min_spacing"
  | "battery_reserve"
  | "battery_floor"
  | "max_units"
  | "unplannable"
  | "unsupported";

export type Violation = { rule: Rule; message: string };

export type Verdict =
  /** Dispatch it. Carries the resolved targets so the caller need not re-plan. */
  | { kind: "pass"; targets: UnitTarget[] }
  /** Refuse it. The message is written to be fed back to an agent as tool output. */
  | { kind: "violate"; violations: Violation[] }
  /** Legal but beyond delegated authority — queue for operator approval. */
  | { kind: "exceeds-authority"; reasons: Violation[]; targets: UnitTarget[] };

/** Below this, an aircraft is on the ground as far as starting a survey goes. */
const SURVEY_MIN_ALT_M = 3;

/** Float slack so a formation generated exactly at the floor is not falsely refused. */
const SPACING_SLACK_M = 0.01;

/** Commands a unit must always be allowed to execute, whatever its battery state. */
const RECOVERY_VERBS = new Set<Command["verb"]>(["land", "halt"]);

export function check(order: Order, envelope: Envelope, world: WorldState): Verdict {
  const { command } = order;

  let targets: UnitTarget[];
  try {
    targets = plan(command, world);
  } catch (err) {
    // A command that cannot be planned — unknown unit, missing position — is refused
    // here rather than thrown, so an agent receives it as correctable tool output.
    return {
      kind: "violate",
      violations: [{ rule: "unplannable", message: String(err instanceof Error ? err.message : err) }],
    };
  }

  // --- Hard limits: bind everyone, including the pilot. ---
  let violations: Violation[] = targetViolations(targets, envelope, world, command.units);

  // land and halt do not move the aircraft sideways, so the geofence — a limit on where
  // aircraft go — cannot be made worse by them; refusing them outside the fence only keeps
  // the aircraft out there longer. halt holds where everything already is, so spacing
  // cannot be made worse either. land keeps spacing: descending onto a parked aircraft is
  // the collision the rule exists for (the watchdog moves clear first, see landing.ts).
  if (RECOVERY_VERBS.has(command.verb)) {
    violations = violations.filter((v) => v.rule !== "geofence" && !(command.verb === "halt" && v.rule === "min_spacing"));
  }

  // A survey's targets are only where each unit starts. Every lane end is held to the
  // ceiling and the fence now, one at a time — spacing between them is not the point (a
  // unit's own lanes are metres apart by design), and the tick checks each setpoint
  // against the other units as it goes.
  if (command.verb === "survey") {
    // An aircraft must already be flying. The bridge turns a goto to a grounded aircraft
    // into a takeoff, so a survey would otherwise launch it as a side effect — measured in
    // SITL, it tried exactly that on two whose own takeoff had failed. Taking off is an
    // order of its own. A rover surveys from the ground.
    for (const u of unitsById(world, command.units)) {
      if (u.vehicleClass !== "rover" && u.altRelM < SURVEY_MIN_ALT_M) {
        violations.push({ rule: "unplannable", message: `on_ground: ${u.name} is not flying — take off before surveying` });
      }
    }
    const job = startSurvey(command, world);
    const seen = new Set(violations.map((v) => v.message));
    for (const w of surveyWaypoints(job, world)) {
      for (const v of targetViolations([w], envelope, world, world.units.map((u) => u.id))) {
        if (!seen.has(v.message)) { seen.add(v.message); violations.push(v); }
      }
    }
  }

  // A verb this kind of vehicle cannot carry out — a rover told to take off, a plane to
  // turn in place — is refused like a hard limit, with the reason (vehicles.ts).
  for (const unit of unitsById(world, command.units)) {
    const why = unsupportedReason(command, unit.vehicleClass, unit.loadout ?? []);
    if (why) violations.push({ rule: "unsupported", message: `unsupported: ${unit.name} — ${why}` });
  }

  // The watchdog is the platform bringing an aircraft down — landing it, or moving it the
  // few metres to somewhere it can land. Battery limits exist to stop flights starting on
  // a low battery; applied to the watchdog they would refuse the recovery itself.
  const batteryApplies = order.issuedBy.kind !== "watchdog" && !RECOVERY_VERBS.has(command.verb);

  // A battery below the hard floor is not a judgement call. Refused as a violation so
  // there is no approve button — an operator can waive the reserve, never the floor.
  // Recovery verbs are exempt: refusing `land` on a flat battery would be the worst rule
  // in the system.
  if (envelope.batteryFloorPct > 0 && batteryApplies) {
    for (const unit of unitsById(world, command.units)) {
      if (unit.batteryPct < envelope.batteryFloorPct) {
        violations.push({
          rule: "battery_floor",
          message:
            `battery_floor: ${unit.id} at ${unit.batteryPct}%, hard floor is ` +
            `${envelope.batteryFloorPct}% — land or halt only`,
        });
      }
    }
  }

  if (violations.length > 0) return { kind: "violate", violations };

  // --- Authority limits: legal, but need a human to say yes. ---

  const reasons: Violation[] = [];

  if (batteryApplies) {
    for (const unit of unitsById(world, command.units)) {
      if (unit.batteryPct < envelope.batteryReservePct) {
        reasons.push({
          rule: "battery_reserve",
          message: `battery_reserve: ${unit.id} at ${unit.batteryPct}%, reserve is ${envelope.batteryReservePct}%`,
        });
      }
    }
  }

  if (order.issuedBy.kind === "agent" && command.units.length > envelope.maxUnitsPerAgent) {
    reasons.push({
      rule: "max_units",
      message: `max_units: agent ${order.issuedBy.agentId} commanded ${command.units.length} units, cap is ${envelope.maxUnitsPerAgent}`,
    });
  }

  if (reasons.length > 0) return { kind: "exceeds-authority", reasons, targets };

  return { kind: "pass", targets };
}

/**
 * The hard limits that apply to a set of resolved targets: ceiling, floor, geofence and
 * spacing. Split out of check() so a continuous order (orbit, follow) can hold every
 * setpoint it derives to the same limits the order itself was checked against.
 *
 * `commanded` is the set of units the targets belong to; every other unit with a known
 * position is an obstacle the targets must keep clear of.
 */
export function targetViolations(
  targets: readonly UnitTarget[],
  envelope: Envelope,
  world: WorldState,
  commanded: readonly UnitId[],
): Violation[] {
  const violations: Violation[] = [];
  for (const t of targets) {
    if (t.altRelM != null && t.altRelM > envelope.altCeilingM) {
      violations.push({
        rule: "alt_ceiling",
        message: `alt_ceiling: ${t.unitId} commanded to ${t.altRelM} m, ceiling is ${envelope.altCeilingM} m`,
      });
    }
    if (t.altRelM != null && t.altRelM < envelope.altFloorM) {
      violations.push({
        rule: "alt_floor",
        message: `alt_floor: ${t.unitId} commanded to ${t.altRelM} m, floor is ${envelope.altFloorM} m`,
      });
    }
    if (t.at) {
      const d = distanceMeters(envelope.home.lat, envelope.home.lng, t.at.lat, t.at.lng);
      if (d > envelope.geofenceRadiusM) {
        violations.push({
          rule: "geofence",
          message: `geofence: ${t.unitId} destination is ${d.toFixed(0)} m from home, limit is ${envelope.geofenceRadiusM} m`,
        });
      }
    }
  }

  // Spacing only constrains commands that actually place units somewhere.
  //
  // Measured in three dimensions. A vertical stack sits on one ground position with
  // tens of metres between layers: a check that only measured ground distance would
  // read that as zero separation and refuse a formation that is nowhere near itself.
  //
  // A target whose altitude is null means "leave it unchanged", so the effective
  // altitude is whatever the unit is at now — resolvable exactly, because check() has
  // the world snapshot.
  const currentAlt = new Map(world.units.map((u) => [u.id, u.altRelM]));
  const placed = targets.filter((t) => t.at != null);
  const threshold = envelope.minSpacingM - SPACING_SLACK_M;
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]!;
      const b = placed[j]!;
      const ground = distanceMeters(a.at!.lat, a.at!.lng, b.at!.lat, b.at!.lng);
      const altA = a.altRelM ?? currentAlt.get(a.unitId) ?? 0;
      const altB = b.altRelM ?? currentAlt.get(b.unitId) ?? 0;
      const d = Math.hypot(ground, altA - altB);
      if (d < threshold) {
        violations.push({
          rule: "min_spacing",
          message: `min_spacing: ${a.unitId}↔${b.unitId} would be ${d.toFixed(1)} m apart, floor is ${envelope.minSpacingM} m`,
        });
      }
    }
  }


  // Clear of everything else, too. Spacing between targets alone let `follow` send a unit
  // onto the leader's own position, and a goto onto a parked aircraft: neither is in the
  // order, so neither was compared. Measured against where those units are now.
  const inOrder = new Set(commanded);
  for (const t of placed) {
    const altT = t.altRelM ?? currentAlt.get(t.unitId) ?? 0;
    for (const other of world.units) {
      if (inOrder.has(other.id) || !other.position) continue;
      const ground = distanceMeters(t.at!.lat, t.at!.lng, other.position.lat, other.position.lng);
      const d = Math.hypot(ground, altT - other.altRelM);
      if (d < threshold) {
        violations.push({
          rule: "min_spacing",
          message: `min_spacing: ${t.unitId} would be ${d.toFixed(1)} m from ${other.id}, floor is ${envelope.minSpacingM} m`,
        });
      }
    }
  }

  return violations;
}
