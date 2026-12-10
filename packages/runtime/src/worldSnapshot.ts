// Registry + live telemetry → the WorldState value that plan() and check() consume.
//
// This is the seam between the I/O world and the pure one. Everything downstream of
// here is a pure function over this snapshot.

import type { Unit, WorldState, Zone } from "@scdrone/commands";
import type { UnitRecord } from "./registry.js";
import type { TelemetryCache } from "./telemetryCache.js";

/** Telemetry older than this is treated as absent. */
export const DEFAULT_STALE_MS = 10_000;

export function buildWorldState(
  units: readonly UnitRecord[],
  cache: TelemetryCache,
  nowMs: number,
  staleMs: number = DEFAULT_STALE_MS,
  zones: readonly Zone[] = [],
): WorldState {
  const out: Unit[] = units.map((u) => {
    const s = cache.getFresh(u.sysid, nowMs, staleMs);
    return {
      id: u.id,
      name: u.name,
      vehicleClass: u.vehicleClass,
      tier: u.tier,
      // A stale or missing sample yields a null position, which makes plan() fail with
      // `no_position: <id>` — an actionable message — rather than acting on a position
      // the vehicle has already left.
      position: s ? { lat: s.lat, lng: s.lng } : null,
      altRelM: s?.altRelM ?? 0,
      // Unreported velocity reads as stationary. That is conservative for conflict
      // prediction: it never invents closure that is not there.
      velocity: s?.velocityENU ?? { e: 0, n: 0, u: 0 },
      // Unknown battery reads as 0 so the reserve check errs toward asking a human,
      // never toward assuming a healthy pack.
      batteryPct: s?.batteryPct ?? 0,
      armed: s?.armed ?? false,
      lastTelemetryAt: s?.receivedAt ?? 0,
      loadout: u.loadout,
    };
  });
  return { units: out, zones, nowMs };
}
