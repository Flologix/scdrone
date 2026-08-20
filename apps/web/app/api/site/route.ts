// The site envelope: where home is, and the limits that apply there.
//
// Editable because a flying site is a property of where you are standing. Every value is
// bounded server-side — an operator may move the geofence, not remove it.

import { getPool, loadSiteEnvelope, updateSite, type SitePatch } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const rt = await getRuntime();
  const e = await rt.envelope();
  return Response.json({
    home: e.home,
    geofence_radius_m: e.geofenceRadiusM,
    alt_ceiling_m: e.altCeilingM,
    alt_floor_m: e.altFloorM,
    min_spacing_m: e.minSpacingM,
    battery_reserve_pct: e.batteryReservePct,
    battery_floor_pct: e.batteryFloorPct,
    max_units_per_agent: e.maxUnitsPerAgent,
  });
}

/** Bounds that hold whatever the form sends. Beyond these it is not a site, it is a bug. */
const LIMITS: Record<string, [number, number]> = {
  homeLat: [-90, 90],
  homeLng: [-180, 180],
  geofenceRadiusM: [10, 50_000],
  altCeilingM: [5, 500],
  altFloorM: [0, 400],
  minSpacingM: [0, 200],
  batteryReservePct: [0, 100],
  batteryFloorPct: [0, 100],
  maxUnitsPerAgent: [1, 200],
};

const FIELDS: Array<[string, keyof SitePatch]> = [
  ["home_lat", "homeLat"], ["home_lng", "homeLng"],
  ["geofence_radius_m", "geofenceRadiusM"], ["alt_ceiling_m", "altCeilingM"],
  ["alt_floor_m", "altFloorM"], ["min_spacing_m", "minSpacingM"],
  ["battery_reserve_pct", "batteryReservePct"], ["battery_floor_pct", "batteryFloorPct"],
  ["max_units_per_agent", "maxUnitsPerAgent"],
];

export async function PATCH(req: Request) {
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const patch: SitePatch = {};

  for (const [wire, key] of FIELDS) {
    if (body[wire] == null) continue;
    const n = Number(body[wire]);
    const [lo, hi] = LIMITS[key]!;
    if (!Number.isFinite(n) || n < lo || n > hi) {
      return Response.json(
        { error: "out_of_range", field: wire, detail: `${wire} must be between ${lo} and ${hi}` },
        { status: 400 },
      );
    }
    (patch as Record<string, number>)[key] = n;
  }

  const rt = await getRuntime();
  const pool = getPool(rt.config.databaseUrl);

  // The floor sitting above the reserve would make every flight unapprovable, which is
  // a configuration mistake rather than a safety stance. Caught here with a readable
  // message rather than by the table's own constraint.
  const current = await loadSiteEnvelope(pool, rt.config.envelope);
  const reserve = patch.batteryReservePct ?? current.batteryReservePct;
  const floor = patch.batteryFloorPct ?? current.batteryFloorPct;
  if (floor > reserve) {
    return Response.json(
      { error: "floor_above_reserve", detail: `the hard floor (${floor}%) cannot exceed the reserve (${reserve}%)` },
      { status: 400 },
    );
  }

  const e = await updateSite(pool, patch);
  console.log("[web] site envelope updated:", JSON.stringify(patch));
  return Response.json({ ok: true, home: e.home, geofence_radius_m: e.geofenceRadiusM });
}
