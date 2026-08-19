import { describe, expect, test, vi } from "vitest";
import { DEFAULT_ENVELOPE, type Envelope, type Order, type WorldState } from "@scdrone/commands";
import { executeOrder } from "./execute.js";
import type { UnitRecord } from "./registry.js";

const envelope: Envelope = { ...DEFAULT_ENVELOPE, home: { lat: -35.363262, lng: 149.165237 } };

const unit = (id: string, sysid: number): UnitRecord => ({
  id, name: `SITL-${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});

const world = (id: string): WorldState => ({
  nowMs: 1_000,
  units: [{
    id, name: "SITL-1", vehicleClass: "multicopter", tier: { tier: "waypoint" },
    position: { lat: -35.363262, lng: 149.165237 }, altRelM: 30,
    velocity: { e: 0, n: 0, u: 0 }, batteryPct: 90, armed: true, lastTelemetryAt: 1_000,
  }],
});

const order = (id: string, at = { lat: -35.3630, lng: 149.1655 }): Order => ({
  id: "order-1",
  command: { verb: "goto", units: [id], at },
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
});

/** A publisher that records rather than connecting to a broker. */
function fakePublisher() {
  const sent: Array<{ topic: string; payload: unknown }> = [];
  return {
    sent,
    isConnected: () => true,
    publishJson: async (topic: string, payload: unknown) => { sent.push({ topic, payload }); },
  };
}

/** A pool that records the inserted order row and returns a fixed id. */
function fakePool() {
  const inserted: unknown[][] = [];
  return {
    inserted,
    query: vi.fn(async (_sql: string, params: unknown[]) => {
      inserted.push(params);
      return { rows: [{ id: "order-row-1" }] };
    }),
  };
}

describe("executeOrder", () => {
  test("a passing order dispatches and logs as dispatched", async () => {
    const id = "u-1";
    const pub = fakePublisher();
    const pool = fakePool();
    const r = await executeOrder(order(id), envelope, world(id), {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("pass");
    expect(r.dispatched).toBe(true);
    expect(r.published).toHaveLength(1);
    expect(pub.sent[0]!.topic).toBe("gcs/commands/drone/1/goto");
    expect(r.orderId).toBe("order-row-1");
  });

  test("a violating order is logged but never published", async () => {
    // 900 m is above the 120 m ceiling.
    const id = "u-1";
    const pub = fakePublisher();
    const pool = fakePool();
    const bad: Order = {
      ...order(id),
      command: { verb: "goto", units: [id], at: { lat: -35.3630, lng: 149.1655 }, alt: 900 },
    };
    const r = await executeOrder(bad, envelope, world(id), {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("violate");
    expect(r.dispatched).toBe(false);
    expect(pub.sent).toHaveLength(0);
    // Refusals are still audited — "why did it not do that" needs a record too.
    expect(pool.inserted).toHaveLength(1);
  });

  test("an exceeds-authority order does not dispatch", async () => {
    // Battery under the 20% reserve puts a goto beyond delegated authority.
    const id = "u-1";
    const w = world(id);
    w.units[0]!.batteryPct = 5;
    const pub = fakePublisher();
    const pool = fakePool();
    const r = await executeOrder(order(id), envelope, w, {
      pool: pool as never, publisher: pub, units: [unit(id, 1)], commandPrefix: "gcs/commands",
    });

    expect(r.verdict.kind).toBe("exceeds-authority");
    expect(r.dispatched).toBe(false);
    expect(pub.sent).toHaveLength(0);
  });

  test("an approved order dispatches even though it still exceeds authority", async () => {
    // Approval IS the granting of authority. Without this, approving an order whose
    // reason still holds re-runs check(), gets exceeds-authority again, and writes a
    // fresh `pending` row — the queue spawns a new entry every time it is approved and
    // never drains.
    const id = "u-1";
    const w = world(id);
    w.units[0]!.batteryPct = 5;
    const pub = fakePublisher();
    const pool = fakePool();
    const r = await executeOrder(order(id), envelope, w, {
      pool: pool as never, publisher: pub, units: [unit(id, 1)],
      commandPrefix: "gcs/commands", approved: true,
    });

    expect(r.verdict.kind).toBe("exceeds-authority");
    expect(r.dispatched).toBe(true);
    expect(pub.sent).toHaveLength(1);
  });

  test("an approved order is not queued again", async () => {
    const id = "u-1";
    const w = world(id);
    w.units[0]!.batteryPct = 5;
    const pool = fakePool();
    await executeOrder(order(id), envelope, w, {
      pool: pool as never, publisher: fakePublisher(), units: [unit(id, 1)],
      commandPrefix: "gcs/commands", approved: true,
    });
    // approval is the seventh bound parameter of the INSERT.
    expect(pool.inserted[0]![6]).toBeNull();
  });

  test("approval does not override a hard limit", async () => {
    // An operator may grant authority. They may not raise the ceiling.
    const id = "u-1";
    const pub = fakePublisher();
    const bad: Order = {
      ...order(id),
      command: { verb: "goto", units: [id], at: { lat: -35.3630, lng: 149.1655 }, alt: 900 },
    };
    const r = await executeOrder(bad, envelope, world(id), {
      pool: fakePool() as never, publisher: pub, units: [unit(id, 1)],
      commandPrefix: "gcs/commands", approved: true,
    });
    expect(r.verdict.kind).toBe("violate");
    expect(r.dispatched).toBe(false);
    expect(pub.sent).toHaveLength(0);
  });

  test("logs the issuer, so an agent order is distinguishable from a pilot order", async () => {
    const id = "u-1";
    const pool = fakePool();
    await executeOrder(
      { ...order(id), issuedBy: { kind: "agent", agentId: "agent-7" } },
      envelope, world(id),
      { pool: pool as never, publisher: fakePublisher(), units: [unit(id, 1)], commandPrefix: "gcs/commands" },
    );
    // issued_by is the second bound parameter of the INSERT.
    expect(JSON.parse(pool.inserted[0]![1] as string)).toEqual({ kind: "agent", agentId: "agent-7" });
  });
});
