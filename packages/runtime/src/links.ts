// The link list: which MAVLink connections the link service should hold open.
//
// The `links` table is the record; the retained MQTT topic is how the link service
// (packages/link/src/service.js, a separate process) learns it. Topic names are repeated
// there — the link service is plain JS outside this package's build.

import type { Db } from "./db.js";

export const LINK_TOPICS = {
  desired: "scdrone/links/desired",
  status: "scdrone/links/status",
  ports: "scdrone/links/ports",
} as const;

export type LinkRow = { id: string; uri: string; enabled: boolean };

export async function loadLinks(db: Db): Promise<LinkRow[]> {
  const { rows } = await db.query<LinkRow>(`SELECT id, uri, enabled FROM links ORDER BY created_at`);
  return rows;
}

/** Add a connection, or re-enable it if it is already listed. */
export async function addLink(db: Db, uri: string): Promise<LinkRow> {
  const { rows } = await db.query<LinkRow>(
    `INSERT INTO links (uri) VALUES ($1)
     ON CONFLICT (uri) DO UPDATE SET enabled = true
     RETURNING id, uri, enabled`,
    [uri.trim()],
  );
  return rows[0]!;
}

export async function setLinkEnabled(db: Db, id: string, enabled: boolean): Promise<boolean> {
  const { rowCount } = await db.query(`UPDATE links SET enabled = $2 WHERE id = $1`, [id, enabled]);
  return (rowCount ?? 0) > 0;
}

export async function deleteLink(db: Db, id: string): Promise<boolean> {
  const { rowCount } = await db.query(`DELETE FROM links WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}

/** The payload for LINK_TOPICS.desired: every enabled connection. */
export function desiredLinks(rows: readonly LinkRow[]): { links: string[] } {
  return { links: rows.filter((r) => r.enabled).map((r) => r.uri) };
}
