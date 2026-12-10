// Editing and removing one aircraft.

import { isLoadoutItem, LOADOUT_ITEMS, type VehicleClass } from "@scdrone/commands";
import { deleteUnit, getPool, UnitConflict, updateUnit } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    name?: unknown; sysid?: unknown; vehicle_class?: unknown; loadout?: unknown;
  };

  const patch: { name?: string; sysid?: number; vehicleClass?: VehicleClass; loadout?: string[] } = {};
  if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
  if (body.sysid != null) {
    const n = Number(body.sysid);
    if (!Number.isInteger(n) || n < 1 || n > 255) {
      return Response.json({ error: "bad_sysid", detail: "must be 1–255" }, { status: 400 });
    }
    patch.sysid = n;
  }
  if (typeof body.vehicle_class === "string") patch.vehicleClass = body.vehicle_class as VehicleClass;
  // What it carries decides its roles (roles.ts) — a camera makes it a surveyor.
  if (body.loadout != null) {
    const items = Array.isArray(body.loadout) ? body.loadout.map(String) : null;
    if (!items || !items.every(isLoadoutItem)) {
      return Response.json({ error: "bad_loadout", allowed: LOADOUT_ITEMS }, { status: 400 });
    }
    patch.loadout = [...new Set(items)];
  }

  const rt = await getRuntime();
  try {
    const unit = await updateUnit(getPool(rt.config.databaseUrl), id, patch);
    if (!unit) return Response.json({ error: "not_found" }, { status: 404 });
    return Response.json({ id: unit.id, name: unit.name, sysid: unit.sysid, loadout: unit.loadout });
  } catch (err) {
    if (err instanceof UnitConflict) {
      return Response.json({ error: "conflict", field: err.field, detail: err.message }, { status: 409 });
    }
    throw err;
  }
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const rt = await getRuntime();

  // Refuse to remove an aircraft that is currently talking to us. Deleting a connected
  // vehicle leaves it flying with nothing on this side that knows it exists — its
  // telemetry keeps arriving for a sysid the registry no longer has, and no order can be
  // addressed to it, including a recall.
  const world = await rt.world();
  const live = world.units.find((u) => u.id === id);
  if (live?.position != null) {
    return Response.json(
      {
        error: "unit_connected",
        detail: `${live.name} is currently reporting telemetry. Land it and wait for the link to drop before removing it.`,
      },
      { status: 409 },
    );
  }

  const removed = await deleteUnit(getPool(rt.config.databaseUrl), id);
  return Response.json({ id, removed }, { status: removed ? 200 : 404 });
}
