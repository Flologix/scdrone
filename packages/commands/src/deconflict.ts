// Deconfliction — the platform's reason to exist.
//
// A unit with onboard intelligence still sees only its own situation. Noticing that two
// agents have both claimed unit 7, or that two independently-planned routes converge on
// the same airspace, is inherently central work that no amount of edge AI removes.
//
// Claims are expressed in a local ENU frame, so separation is a plain vector norm and
// altitude is not a special case. With velocity available, conflicts can also be
// predicted before they happen — which is the difference between deconfliction and
// collision reporting.
//
// Predictions WARN. They are not wired into the envelope's pass/violate decision:
// straight-line extrapolation over turning aircraft produces false positives, and a
// predictor that cries wolf gets ignored. The signal earns veto power by being right
// first.

import { closestApproach, DEFAULT_HORIZON_S } from "./cpa.js";
import type { Issuer } from "./command.js";
import { norm, sub, type Vec3 } from "./vec3.js";
import type { Meters, UnitId } from "./types.js";

/** One party's intent to place one unit somewhere, with its current motion. */
export type Claim = {
  unitId: UnitId;
  owner: Issuer;
  /** Position in the operation's ENU frame, metres. */
  at: Vec3;
  /** Velocity in the same frame, m/s. Zero for a unit that is not moving. */
  velocity: Vec3;
};

export type Conflict =
  | { kind: "contested_unit"; unitId: UnitId; message: string }
  | { kind: "separation"; unitIds: [UnitId, UnitId]; distanceM: number; message: string }
  | {
      kind: "predicted";
      unitIds: [UnitId, UnitId];
      inSeconds: number;
      distanceM: number;
      message: string;
    };

const ownerLabel = (o: Issuer): string => (o.kind === "agent" ? o.agentId : o.kind);

export function deconflict(
  claims: readonly Claim[],
  minSpacingM: Meters,
  horizonSeconds: number = DEFAULT_HORIZON_S,
): Conflict[] {
  const conflicts: Conflict[] = [];

  // --- Contested units: two agents claiming the same unit. ---
  //
  // A pilot claim is not a conflict — the pilot always preempts, which is the rule that
  // makes operator-versus-agent contention impossible by construction. The watchdog
  // preempts the same way.
  const byUnit = new Map<UnitId, Claim[]>();
  for (const c of claims) {
    const list = byUnit.get(c.unitId);
    if (list) list.push(c);
    else byUnit.set(c.unitId, [c]);
  }
  for (const [unitId, list] of byUnit) {
    if (list.some((c) => c.owner.kind !== "agent")) continue;
    const agents = [...new Set(list.map((c) => ownerLabel(c.owner)))];
    if (agents.length > 1) {
      conflicts.push({
        kind: "contested_unit",
        unitId,
        message: `contested_unit: ${unitId} claimed by ${agents.join(" and ")}`,
      });
    }
  }

  // --- Separation, present and predicted. ---
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i]!;
      const b = claims[j]!;
      // Two claims on the same aircraft cannot collide with each other. That is a
      // contested_unit finding, already reported above.
      if (a.unitId === b.unitId) continue;

      const now = norm(sub(b.at, a.at));
      if (now < minSpacingM) {
        conflicts.push({
          kind: "separation",
          unitIds: [a.unitId, b.unitId],
          distanceM: now,
          message: `separation: ${a.unitId} and ${b.unitId} are ${now.toFixed(1)} m apart, floor is ${minSpacingM} m`,
        });
        // Already breached — reporting a prediction as well would be noise.
        continue;
      }

      const cpa = closestApproach(
        { p: a.at, v: a.velocity },
        { p: b.at, v: b.velocity },
        horizonSeconds,
      );
      // t === 0 means the pair is separating or stationary; that is the present case,
      // already handled above.
      if (cpa.tSeconds > 0 && cpa.distanceM < minSpacingM) {
        conflicts.push({
          kind: "predicted",
          unitIds: [a.unitId, b.unitId],
          inSeconds: cpa.tSeconds,
          distanceM: cpa.distanceM,
          message: `predicted: ${a.unitId} and ${b.unitId} converge to ${cpa.distanceM.toFixed(1)} m in ${cpa.tSeconds.toFixed(0)} s, floor is ${minSpacingM} m`,
        });
      }
    }
  }

  return conflicts;
}
