// The unit registry: who exists, how to reach them, and what they accept.
//
// Row mapping is separated from the query so the mapping is testable without a
// database. `loadUnits` is the only function here that does I/O.

import type { Db } from "./db.js";
import type { UnitId, UnitTier, VehicleClass } from "@scdrone/commands";

/** A row of the `units` table, exactly as Postgres returns it. */
export type UnitRow = {
  id: string;
  name: string;
  vehicle_class: VehicleClass;
  tier: "waypoint" | "intent";
  intent_verbs: string[];
  sysid: number;
  loadout?: string[] | null;
};

/** A unit as the runtime uses it: identity, addressing, and capability. */
export type UnitRecord = {
  id: UnitId;
  name: string;
  vehicleClass: VehicleClass;
  tier: UnitTier;
  /** MAVLink system id — how the bridge addresses this vehicle. */
  sysid: number;
  /** What it carries (roles.ts). */
  loadout: string[];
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

  return { id: row.id, name: row.name, vehicleClass: row.vehicle_class, tier, sysid: row.sysid, loadout: row.loadout ?? [] };
}

/** Load every unit. Small fleets; no pagination. */
export async function loadUnits(pool: Db): Promise<UnitRecord[]> {
  const { rows } = await pool.query<UnitRow>(
    `SELECT id, name, vehicle_class, tier, intent_verbs, sysid, loadout FROM units ORDER BY sysid`,
  );
  return rows.map(rowToUnitRecord);
}

// ── fleet management ────────────────────────────────────────────────────────
//
// Adding an aircraft used to mean editing db/init.sql and recreating the database, which
// is fine for a simulator and not fine for anyone with a real drone.

export type NewUnit = {
  name: string;
  sysid: number;
  vehicleClass: VehicleClass;
  tier?: "waypoint" | "intent";
};

export class UnitConflict extends Error {
  constructor(public readonly field: "name" | "sysid", message: string) {
    super(message);
    this.name = "UnitConflict";
  }
}

/** Postgres unique-violation. Turned into a message an operator can act on. */
function asConflict(err: unknown, u: { name: string; sysid: number }): never {
  const e = err as { code?: string; constraint?: string; detail?: string };
  if (e?.code === "23505") {
    if (e.constraint?.includes("sysid") || e.detail?.includes("sysid")) {
      throw new UnitConflict("sysid", `MAVLink sysid ${u.sysid} is already used by another aircraft`);
    }
    throw new UnitConflict("name", `an aircraft named "${u.name}" already exists`);
  }
  if (e?.code === "23514") {
    throw new UnitConflict("sysid", `sysid must be between 1 and 255, got ${u.sysid}`);
  }
  throw err;
}

export async function insertUnit(pool: Db, unit: NewUnit): Promise<UnitRecord> {
  try {
    const { rows } = await pool.query<UnitRow>(
      `INSERT INTO units (name, vehicle_class, tier, sysid) VALUES ($1, $2, $3, $4)
       RETURNING id, name, vehicle_class, tier, intent_verbs, sysid, loadout`,
      [unit.name.trim(), unit.vehicleClass, unit.tier ?? "waypoint", unit.sysid],
    );
    return rowToUnitRecord(rows[0]!);
  } catch (err) {
    return asConflict(err, unit);
  }
}

export async function updateUnit(
  pool: Db,
  id: string,
  patch: { name?: string; sysid?: number; vehicleClass?: VehicleClass; loadout?: readonly string[] },
): Promise<UnitRecord | null> {
  try {
    const { rows } = await pool.query<UnitRow>(
      `UPDATE units SET
         name          = COALESCE($2, name),
         sysid         = COALESCE($3, sysid),
         vehicle_class = COALESCE($4, vehicle_class),
         loadout       = COALESCE($5::text[], loadout)
       WHERE id = $1
       RETURNING id, name, vehicle_class, tier, intent_verbs, sysid, loadout`,
      [id, patch.name?.trim() ?? null, patch.sysid ?? null, patch.vehicleClass ?? null, patch.loadout ? [...patch.loadout] : null],
    );
    return rows[0] ? rowToUnitRecord(rows[0]) : null;
  } catch (err) {
    return asConflict(err, { name: patch.name ?? "", sysid: patch.sysid ?? 0 });
  }
}

export async function deleteUnit(pool: Db, id: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM units WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}
