// The site envelope, stored rather than configured.
//
// A flying site is a property of where you are standing, not of how the process was
// launched. Keeping home, geofence and the safety limits in the database means moving to
// a new field is a form, not a dotfile edit and three restarts.
//
// This does not weaken the rule that the envelope is code rather than prompt. An agent
// has no route to this table; changing it is an operator act, and whatever it says is
// then applied identically to every order regardless of who issued it.

import type { Envelope } from "@scdrone/commands";
import type { Pool } from "pg";

type SiteRow = {
  home_lat: number; home_lng: number; geofence_radius_m: number;
  alt_ceiling_m: number; alt_floor_m: number; min_spacing_m: number;
  battery_reserve_pct: number; battery_floor_pct: number; max_units_per_agent: number;
};

const toEnvelope = (r: SiteRow): Envelope => ({
  home: { lat: r.home_lat, lng: r.home_lng },
  geofenceRadiusM: r.geofence_radius_m,
  altCeilingM: r.alt_ceiling_m,
  altFloorM: r.alt_floor_m,
  minSpacingM: r.min_spacing_m,
  batteryReservePct: r.battery_reserve_pct,
  batteryFloorPct: r.battery_floor_pct,
  maxUnitsPerAgent: r.max_units_per_agent,
});

export async function loadEnvelope(pool: Pool): Promise<SiteRow | null> {
  const { rows } = await pool.query<SiteRow>(`SELECT * FROM site_config WHERE id`);
  return rows[0] ?? null;
}

/** The stored envelope, or the caller's fallback when the row is missing. */
export async function loadSiteEnvelope(pool: Pool, fallback: Envelope): Promise<Envelope> {
  const row = await loadEnvelope(pool);
  return row ? toEnvelope(row) : fallback;
}

export type SitePatch = Partial<{
  homeLat: number; homeLng: number; geofenceRadiusM: number;
  altCeilingM: number; altFloorM: number; minSpacingM: number;
  batteryReservePct: number; batteryFloorPct: number; maxUnitsPerAgent: number;
}>;

export async function updateSite(pool: Pool, patch: SitePatch): Promise<Envelope> {
  const { rows } = await pool.query<SiteRow>(
    `UPDATE site_config SET
       home_lat            = COALESCE($1, home_lat),
       home_lng            = COALESCE($2, home_lng),
       geofence_radius_m   = COALESCE($3, geofence_radius_m),
       alt_ceiling_m       = COALESCE($4, alt_ceiling_m),
       alt_floor_m         = COALESCE($5, alt_floor_m),
       min_spacing_m       = COALESCE($6, min_spacing_m),
       battery_reserve_pct = COALESCE($7, battery_reserve_pct),
       battery_floor_pct   = COALESCE($8, battery_floor_pct),
       max_units_per_agent = COALESCE($9, max_units_per_agent),
       updated_at          = now()
     WHERE id RETURNING *`,
    [
      patch.homeLat ?? null, patch.homeLng ?? null, patch.geofenceRadiusM ?? null,
      patch.altCeilingM ?? null, patch.altFloorM ?? null, patch.minSpacingM ?? null,
      patch.batteryReservePct ?? null, patch.batteryFloorPct ?? null,
      patch.maxUnitsPerAgent ?? null,
    ],
  );
  return toEnvelope(rows[0]!);
}

export { toEnvelope };
