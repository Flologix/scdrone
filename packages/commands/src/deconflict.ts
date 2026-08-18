// Deconfliction — the platform's reason to exist.
//
// A unit with onboard intelligence still sees only its own situation. Noticing that two
// agents have both claimed unit 7, or that two independently-planned routes converge on
// the same airspace, is inherently central work that no amount of edge AI removes.
//
// v1 scope: unit-ownership arbitration and co-altitude spacing. Pure function over
// claims; no I/O, no clock.

import type { Issuer } from "./command.js";
import { distanceMeters } from "./geodesy.js";
import type { LatLng, Meters, UnitId } from "./types.js";

/** One party's intent to place one unit somewhere. */
export type Claim = {
  unitId: UnitId;
  owner: Issuer;
  at: LatLng;
  /** Altitude above home, or null when unknown. */
  altRelM: Meters | null;
};

export type Conflict =
  | { kind: "contested_unit"; unitId: UnitId; message: string }
  | { kind: "spacing"; unitIds: [UnitId, UnitId]; distanceM: number; message: string };

/**
 * Vertical separation that counts as deconflicted. Below this, two units at the same
 * ground position are treated as occupying the same airspace.
 */
const ALT_SEPARATION_M = 15;

const ownerLabel = (o: Issuer): string => (o.kind === "pilot" ? "pilot" : o.agentId);

export function deconflict(claims: readonly Claim[], minSpacingM: Meters): Conflict[] {
  const conflicts: Conflict[] = [];

  // --- Contested units: two agents claiming the same unit. ---
  //
  // A pilot claim is not a conflict — the pilot always preempts, which is the rule that
  // makes operator-versus-agent contention impossible by construction.
  const byUnit = new Map<UnitId, Claim[]>();
  for (const c of claims) {
    const list = byUnit.get(c.unitId);
    if (list) list.push(c);
    else byUnit.set(c.unitId, [c]);
  }
  for (const [unitId, list] of byUnit) {
    if (list.some((c) => c.owner.kind === "pilot")) continue;
    const agents = [...new Set(list.map((c) => ownerLabel(c.owner)))];
    if (agents.length > 1) {
      conflicts.push({
        kind: "contested_unit",
        unitId,
        message: `contested_unit: ${unitId} claimed by ${agents.join(" and ")}`,
      });
    }
  }

  // --- Spacing: distinct units routed into the same airspace. ---
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i]!;
      const b = claims[j]!;
      if (a.unitId === b.unitId) continue;

      // A null altitude is treated as co-altitude: an unknown vertical position must
      // not be allowed to silently clear a horizontal conflict.
      const verticallyClear =
        a.altRelM != null && b.altRelM != null && Math.abs(a.altRelM - b.altRelM) >= ALT_SEPARATION_M;
      if (verticallyClear) continue;

      const d = distanceMeters(a.at.lat, a.at.lng, b.at.lat, b.at.lng);
      if (d < minSpacingM) {
        conflicts.push({
          kind: "spacing",
          unitIds: [a.unitId, b.unitId],
          distanceM: d,
          message: `spacing: ${a.unitId} and ${b.unitId} routed ${d.toFixed(1)} m apart, floor is ${minSpacingM} m`,
        });
      }
    }
  }

  return conflicts;
}
