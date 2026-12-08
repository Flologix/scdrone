// The runtime's own queries against PGlite and the real schema — the desktop app's
// database. If one of these fails, the desktop app is broken while Docker still works,
// which nobody would notice until a user did.

import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { fileURLToPath } from "node:url";
import { DEFAULT_ENVELOPE, type Order, type Verdict } from "@scdrone/commands";
import { closePool, getPool, type Db } from "./db.js";
import { deleteUnit, insertUnit, loadUnits, UnitConflict } from "./registry.js";
import { loadPendingOrders, loadRecentOrders, orderLogRow, setApproval, writeOrder } from "./orders.js";
import { loadSiteEnvelope, updateSite } from "./site.js";

let db: Db;
beforeAll(() => {
  process.env.SCDRONE_SCHEMA_SQL = fileURLToPath(new URL("../../../db/init.sql", import.meta.url));
  db = getPool("pglite://memory");
});
afterAll(() => closePool());

describe("PGlite backend", () => {
  test("a fresh database gets the schema, with no units seeded", async () => {
    expect(await loadUnits(db)).toEqual([]);
  });

  test("units: insert, load, conflicts recognised, delete", async () => {
    const u = await insertUnit(db, { name: "Aircraft 7", sysid: 7, vehicleClass: "multicopter" });
    expect((await loadUnits(db)).map((x) => x.sysid)).toEqual([7]);
    // Unique violations must come back as UnitConflict, as they do from pg.
    await expect(insertUnit(db, { name: "Other", sysid: 7, vehicleClass: "multicopter" })).rejects.toBeInstanceOf(UnitConflict);
    expect(await deleteUnit(db, u.id)).toBe(true);
    expect(await deleteUnit(db, u.id)).toBe(false);
  });

  test("orders: audit row, approval queue, JSON round trip", async () => {
    const order: Order = { id: "x", command: { verb: "takeoff", units: ["a"], alt: 15 }, issuedBy: { kind: "watchdog" }, issuedAt: 0 };
    const verdict: Verdict = { kind: "exceeds-authority", reasons: [{ rule: "battery_reserve", message: "low" }], targets: [] };
    const id = await writeOrder(db, orderLogRow(order, verdict, false));
    const pending = await loadPendingOrders(db);
    expect(pending.map((p) => p.id)).toEqual([id]);
    expect(pending[0]!.issuedBy).toEqual({ kind: "watchdog" });
    expect(await setApproval(db, id, "refused")).toBe(true);
    expect(await setApproval(db, id, "approved")).toBe(false);
    expect((await loadRecentOrders(db))[0]!.command).toEqual(order.command);
  });

  test("site config: the seeded row, and an update", async () => {
    const fallback = { ...DEFAULT_ENVELOPE, home: { lat: 0, lng: 0 } };
    expect((await loadSiteEnvelope(db, fallback)).home.lat).toBeCloseTo(-35.363262, 6);
    const e = await updateSite(db, { altCeilingM: 90 });
    expect(e.altCeilingM).toBe(90);
  });
});

describe("links", () => {
  test("add, re-add enables rather than duplicates, disable, delete", async () => {
    const { addLink, deleteLink, desiredLinks, loadLinks, setLinkEnabled } = await import("./links.js");
    const a = await addLink(db, "/dev/ttyUSB0:57600");
    await addLink(db, "udpin:0.0.0.0:14550");
    expect(desiredLinks(await loadLinks(db))).toEqual({ links: ["/dev/ttyUSB0:57600", "udpin:0.0.0.0:14550"] });
    await setLinkEnabled(db, a.id, false);
    expect(desiredLinks(await loadLinks(db)).links).toEqual(["udpin:0.0.0.0:14550"]);
    const again = await addLink(db, " /dev/ttyUSB0:57600 ");
    expect(again.id).toBe(a.id);
    expect(again.enabled).toBe(true);
    expect(await deleteLink(db, a.id)).toBe(true);
    expect((await loadLinks(db)).map((l) => l.uri)).toEqual(["udpin:0.0.0.0:14550"]);
  });
});
