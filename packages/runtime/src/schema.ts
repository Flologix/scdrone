// Bringing an existing database up to db/init.sql.
//
// init.sql is rebased, not migrated — but it only runs on a fresh database, and a desktop
// install's PGlite directory or a Docker volume outlives the code that made it. These
// statements are each idempotent and run at startup, so a database made before a column
// or table existed gains it instead of failing every query that names it. When init.sql
// gains something, it goes here too.

import type { Db } from "./db.js";

export const SCHEMA_UPGRADES: readonly string[] = [
  `ALTER TABLE units ADD COLUMN IF NOT EXISTS loadout TEXT[] NOT NULL DEFAULT '{}'`,
  `CREATE TABLE IF NOT EXISTS zones (
     id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
     name        TEXT NOT NULL UNIQUE,
     polygon     JSONB NOT NULL,
     created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

export async function upgradeSchema(pool: Db): Promise<void> {
  for (const sql of SCHEMA_UPGRADES) await pool.query(sql);
}
