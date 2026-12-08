// One shared database handle. No ORM — raw SQL, same as the predecessor project, because
// that was never the part that hurt.
//
// Two backends behind the one `query()` the runtime uses:
//
//   postgres://…        a pg Pool — the Docker stack and dev-up.sh
//   pglite:///abs/dir   PGlite, Postgres compiled to WASM, running in this process — the
//                       desktop app, which must not ask anyone to install a database
//
// Same SQL dialect, same db/init.sql, so nothing above this file knows which it has.
//
// The PGlite instance hangs off globalThis, not a module `let`: Next.js bundles this
// package once per route, and two PGlite instances on one data directory would each
// believe they own it.

import { Pool } from "pg";
import { readFileSync } from "node:fs";

/** The slice of a database the runtime uses. pg's Pool satisfies it as is. */
export type Db = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
};

const KEY = Symbol.for("scdrone.db");
type Holder = { [KEY]?: { url: string; db: Db; close: () => Promise<void> } };
const holder = globalThis as unknown as Holder;

export function getPool(databaseUrl: string): Db {
  const existing = holder[KEY];
  if (existing) {
    if (existing.url !== databaseUrl) throw new Error(`db: already open on ${existing.url}, asked for ${databaseUrl}`);
    return existing.db;
  }
  const opened = databaseUrl.startsWith("pglite:") ? openPglite(databaseUrl) : openPg(databaseUrl);
  holder[KEY] = { url: databaseUrl, ...opened };
  return opened.db;
}

/** Close the shared handle. Tests and clean shutdown only. */
export async function closePool(): Promise<void> {
  const h = holder[KEY];
  delete holder[KEY];
  await h?.close();
}

function openPg(url: string) {
  const pool = new Pool({ connectionString: url, max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
  return { db: pool as unknown as Db, close: () => pool.end() };
}

/**
 * `pglite:///abs/dir` for a data directory, `pglite://memory` for a throwaway one. A fresh
 * database gets the schema from SCDRONE_SCHEMA_SQL (the launcher passes db/init.sql).
 */
function openPglite(url: string) {
  const dir = url === "pglite://memory" ? undefined : decodeURIComponent(url.replace(/^pglite:\/\//, ""));
  const ready = (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite(dir);
    const { rows } = await pg.query<{ t: string | null }>(`SELECT to_regclass('public.units')::text AS t`);
    if (rows[0]?.t == null) {
      const file = process.env.SCDRONE_SCHEMA_SQL;
      if (!file) throw new Error("db: new PGlite database and SCDRONE_SCHEMA_SQL is not set");
      await pg.exec(readFileSync(file, "utf8"));
    }
    return pg;
  })();
  // A failed open is reported on every query, not swallowed as an unhandled rejection.
  ready.catch(() => {});
  const db: Db = {
    async query(text, params) {
      const pg = await ready;
      const r = await pg.query(text, params as unknown[] | undefined);
      return { rows: r.rows as never[], rowCount: r.affectedRows ?? r.rows.length };
    },
  };
  return { db, close: async () => { await (await ready).close(); } };
}
