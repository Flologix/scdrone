"use client";

// Ghost preview: where the selection will land if the operator commits.
//
// This calls the same pure `plan()` the server calls to dispatch. Not an approximation
// of it, not a client-side reimplementation — the identical function, which is only
// possible because @scdrone/commands has no I/O and no dependencies.

import { useMemo } from "react";
import { normalizeFormationId, plan, startSurvey, ZERO, type Command, type Lane, type Unit, type WorldState, type Zone } from "@scdrone/commands";
import type { WorldStore } from "../world/worldStore";
import type { Ghost } from "./UnitLayer";

export type PendingCommand =
  | { kind: "goto"; at: { lat: number; lng: number } }
  | { kind: "form_up"; shape: string; at: { lat: number; lng: number } | null }
  /** Right-click would survey this zone: preview its lanes and where each unit starts. */
  | { kind: "survey"; zone: Zone };

/**
 * Build a WorldState from the browser's store. The units carry the ids the API knows
 * about, so the resulting plan is exactly what the server would compute.
 */
function browserWorld(
  store: WorldStore,
  selected: ReadonlySet<number>,
  idBySysid: Record<number, string>,
  nowMs: number,
  zones: readonly Zone[] = [],
): { world: WorldState; unitIds: string[] } {
  const units: Unit[] = [];
  const unitIds: string[] = [];
  for (const sysid of selected) {
    const s = store.get(sysid);
    const id = idBySysid[sysid];
    if (!s || !id) continue;
    const pos = store.renderPosition(sysid, nowMs);
    if (!pos) continue;
    units.push({
      id, name: String(sysid), vehicleClass: "multicopter", tier: { tier: "waypoint" },
      position: pos, altRelM: s.altRelM ?? 0,
      velocity: s.velocityENU ?? ZERO,
      batteryPct: s.batteryPct ?? 0, armed: s.armed, lastTelemetryAt: s.receivedAt,
    });
    unitIds.push(id);
  }
  return { world: { units, zones, nowMs }, unitIds };
}

export function useGhosts(
  store: WorldStore,
  selected: ReadonlySet<number>,
  idBySysid: Record<number, string>,
  pending: PendingCommand | null,
): { ghosts: Ghost[]; lanes: Lane[] } {
  return useMemo(() => {
    const none = { ghosts: [], lanes: [] };
    if (!pending || selected.size === 0) return none;
    const now = Date.now();
    const zones = pending.kind === "survey" ? [pending.zone] : [];
    const { world, unitIds } = browserWorld(store, selected, idBySysid, now, zones);
    if (unitIds.length === 0) return none;

    let command: Command;
    let lanes: Lane[] = [];
    if (pending.kind === "survey") {
      command = { verb: "survey", units: unitIds, zone: pending.zone.id };
      // The same lanes the server will fly: startSurvey is the function check() and the
      // Fleet run. A zone too small to survey shows nothing, and refuses on commit.
      try { lanes = startSurvey(command, world).lanes; } catch { return none; }
    } else if (pending.kind === "goto") {
      command = { verb: "goto", units: unitIds, at: pending.at };
    } else {
      // Validate rather than cast: a bad shape from the UI should show no preview, not
      // be forced through the type system and fail later at dispatch.
      const shape = normalizeFormationId(pending.shape);
      if (!shape) return none;
      command = pending.at
        ? { verb: "form_up", units: unitIds, shape, at: pending.at }
        : { verb: "form_up", units: unitIds, shape };
    }

    try {
      const sysidById = new Map<string, number>(
        Object.entries(idBySysid).map(([sys, id]) => [id, Number(sys)]),
      );
      const ghosts = plan(command, world)
        .filter((t) => t.at != null)
        .map((t) => ({ lat: t.at!.lat, lng: t.at!.lng, fromSysid: sysidById.get(t.unitId) }));
      return { ghosts, lanes };
    } catch {
      // A plan that cannot be computed (a unit lost its position mid-hover) simply
      // shows no preview. The operator finds out when they commit and the envelope
      // says why.
      return none;
    }
    // Recomputed on pointer move — cheap, because plan() is pure arithmetic.
  }, [store, selected, idBySysid, pending]);
}
