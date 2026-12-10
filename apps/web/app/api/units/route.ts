// The fleet: which aircraft exist, and how to reach them.
//
// Adding one used to mean editing db/init.sql and recreating the database. That is fine
// for a simulator and not fine for anyone with a real drone.

import type { VehicleClass } from "@scdrone/commands";
import { getPool, insertUnit, UnitConflict } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CLASSES: VehicleClass[] = ["multicopter", "rover", "fixed_wing"];

export async function GET() {
  const rt = await getRuntime();
  // The world snapshot carries live telemetry, so each row can say whether the aircraft
  // is actually talking — the first thing anyone checks after wiring a radio.
  const [units, world] = await Promise.all([rt.units(), rt.world()]);
  const live = new Map(world.units.map((u) => [u.id, u]));

  return Response.json({
    units: units.map((u) => {
      const w = live.get(u.id);
      return {
        id: u.id,
        name: u.name,
        sysid: u.sysid,
        vehicle_class: u.vehicleClass,
        tier: u.tier.tier,
        loadout: u.loadout,
        connected: w?.position != null,
        position: w?.position ?? null,
        alt_rel_m: w?.altRelM ?? null,
        battery_pct: w?.batteryPct ?? null,
        telemetry_age_ms: w?.lastTelemetryAt ? world.nowMs - w.lastTelemetryAt : null,
      };
    }),
    /** What the vehicle has to talk to, shown so the operator does not have to guess. */
    link: {
      mavlink_udp_port: 14550,
      telemetry_topic: `${rt.config.telemetryPrefix}/<sysid>`,
      command_topic: `${rt.config.commandPrefix}/drone/<sysid>/<verb>`,
    },
  });
}

export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as {
    name?: unknown; sysid?: unknown; vehicle_class?: unknown;
  };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const sysid = Number(body.sysid);
  const vehicleClass = String(body.vehicle_class ?? "multicopter") as VehicleClass;

  if (!name) return Response.json({ error: "name_required" }, { status: 400 });
  if (!Number.isInteger(sysid) || sysid < 1 || sysid > 255) {
    return Response.json(
      { error: "bad_sysid", detail: "MAVLink system id must be a whole number from 1 to 255" },
      { status: 400 },
    );
  }
  if (!CLASSES.includes(vehicleClass)) {
    return Response.json({ error: "bad_vehicle_class", detail: CLASSES.join(", ") }, { status: 400 });
  }

  const rt = await getRuntime();
  try {
    const unit = await insertUnit(getPool(rt.config.databaseUrl), { name, sysid, vehicleClass });
    return Response.json({ id: unit.id, name: unit.name, sysid: unit.sysid }, { status: 201 });
  } catch (err) {
    if (err instanceof UnitConflict) {
      return Response.json({ error: "conflict", field: err.field, detail: err.message }, { status: 409 });
    }
    throw err;
  }
}
