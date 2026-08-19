// The unit registry: who exists, how to reach them, and what they accept.
//
// Row mapping is separated from the query so the mapping is testable without a
// database. `loadUnits` is the only function here that does I/O.

import type { Pool } from "pg";
import type { UnitId, UnitTier, VehicleClass } from "@scdrone/commands";

/** A row of the `units` table, exactly as Postgres returns it. */
export type UnitRow = {
  id: string;
  name: string;
  vehicle_class: VehicleClass;
  tier: "waypoint" | "intent";
  intent_verbs: string[];
  sysid: number;
};

/** A unit as the runtime uses it: identity, addressing, and capability. */
export type UnitRecord = {
  id: UnitId;
  name: string;
  vehicleClass: VehicleClass;
  tier: UnitTier;
  /** MAVLink system id — how the bridge addresses this vehicle. */
  sysid: number;
};

const stripSlash = (s: string): string => s.replace(/\/+$/, "");

export function commandTopic(prefix: string, sysid: number, verb: string): string {
  return `${stripSlash(prefix)}/drone/${sysid}/${verb}`;
}

export function telemetryTopic(prefix: string, sysid: number): string {
  return `${stripSlash(prefix)}/${sysid}`;
}

export function rowToUnitRecord(row: UnitRow): UnitRecord {
  if (!Number.isInteger(row.sysid) || row.sysid < 1 || row.sysid > 255) {
    throw new Error(`invalid_sysid: ${row.name} has sysid ${row.sysid}, must be 1-255`);
  }
  let tier: UnitTier;
  if (row.tier === "waypoint") tier = { tier: "waypoint" };
  else if (row.tier === "intent") tier = { tier: "intent", verbs: row.intent_verbs ?? [] };
  else throw new Error(`unknown_tier: ${row.tier}`);

  return { id: row.id, name: row.name, vehicleClass: row.vehicle_class, tier, sysid: row.sysid };
}

/** Load every unit. Small fleets; no pagination. */
export async function loadUnits(pool: Pool): Promise<UnitRecord[]> {
  const { rows } = await pool.query<UnitRow>(
    `SELECT id, name, vehicle_class, tier, intent_verbs, sysid FROM units ORDER BY sysid`,
  );
  return rows.map(rowToUnitRecord);
}
