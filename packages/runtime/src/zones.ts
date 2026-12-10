// Zones: named areas on the map that tasks target. The operator draws them; agents name
// them. Row mapping is separate from the queries, as in registry.ts.

import type { LatLng, Zone } from "@scdrone/commands";
import type { Db } from "./db.js";

type ZoneRow = { id: string; name: string; polygon: unknown };

export class ZoneInvalid extends Error {
  override readonly name = "ZoneInvalid";
}

/** A polygon as the API accepts it: at least three finite [lat, lng] or {lat, lng} corners. */
export function parsePolygon(raw: unknown): LatLng[] {
  if (!Array.isArray(raw)) throw new ZoneInvalid("polygon must be an array of corners");
  const pts = raw.map((p) => {
    const lat = Array.isArray(p) ? p[0] : (p as LatLng)?.lat;
    const lng = Array.isArray(p) ? p[1] : (p as LatLng)?.lng;
    if (typeof lat !== "number" || typeof lng !== "number" || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      throw new ZoneInvalid(`bad corner: ${JSON.stringify(p)}`);
    }
    return { lat, lng };
  });
  if (pts.length < 3) throw new ZoneInvalid(`a zone needs at least 3 corners, got ${pts.length}`);
  return pts;
}

export function rowToZone(row: ZoneRow): Zone {
  const raw = typeof row.polygon === "string" ? JSON.parse(row.polygon) : row.polygon;
  return { id: row.id, name: row.name, polygon: parsePolygon(raw) };
}

export async function loadZones(pool: Db): Promise<Zone[]> {
  const { rows } = await pool.query<ZoneRow>(`SELECT id, name, polygon FROM zones ORDER BY created_at`);
  return rows.map(rowToZone);
}

export async function insertZone(pool: Db, name: string, polygon: unknown): Promise<Zone> {
  const clean = name.trim();
  if (!clean) throw new ZoneInvalid("a zone needs a name");
  const pts = parsePolygon(polygon);
  try {
    const { rows } = await pool.query<ZoneRow>(
      `INSERT INTO zones (name, polygon) VALUES ($1, $2::jsonb) RETURNING id, name, polygon`,
      [clean, JSON.stringify(pts.map((p) => [p.lat, p.lng]))],
    );
    return rowToZone(rows[0]!);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") throw new ZoneInvalid(`a zone named "${clean}" already exists`);
    throw err;
  }
}

export async function deleteZone(pool: Db, id: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM zones WHERE id = $1`, [id]);
  return (rowCount ?? 0) > 0;
}
