import { describe, expect, test } from "vitest";
import {
  distanceMeters, movePoint, plan, type Command, type Envelope, type Order, type TelemetrySample, type WorldState, type Zone,
} from "@scdrone/commands";
import type { Db } from "./db.js";
import { Fleet, UnitsHeld } from "./fleet.js";
import type { executeOrder } from "./execute.js";
import type { dispatch } from "./dispatch.js";
import type { UnitRecord } from "./registry.js";

const HOME = { lat: 45.4215, lng: -75.6972 };
const ENV: Envelope = {
  home: HOME, geofenceRadiusM: 1000, altCeilingM: 120, altFloorM: 0, minSpacingM: 5,
  batteryReservePct: 20, batteryFloorPct: 5, maxUnitsPerAgent: 12,
};

/** A small world the test mutates: positions are what the fake telemetry reports. */
function harness(
  positions: Record<string, { lat: number; lng: number; alt?: number }>,
  classes: Record<string, "multicopter" | "rover" | "fixed_wing"> = {},
  zones: Zone[] = [],
) {
  let now = 1_000_000;
  const units: UnitRecord[] = Object.keys(positions).map((id, i) => ({
    id, name: id, sysid: i + 1, vehicleClass: classes[id] ?? "multicopter", tier: { tier: "waypoint" },
  }) as UnitRecord);
  const samples = new Map<number, TelemetrySample>();
  const report = (id: string, p: {
    lat: number; lng: number; alt?: number; speed?: number; heading?: number; armed?: boolean;
    battery?: number | null; mode?: string;
  }) => {
    const sysid = units.find((u) => u.id === id)!.sysid;
    samples.set(sysid, {
      lat: p.lat, lng: p.lng, altRelM: p.alt ?? 20, altMslM: null, speedMps: p.speed ?? 0,
      velocityENU: { e: 0, n: 0, u: 0 }, headingDeg: p.heading ?? 0, batteryPct: p.battery === undefined ? 90 : p.battery,
      armed: p.armed ?? true, mode: p.mode ?? "GUIDED", ekfOk: true, gpsFix: 3, gpsSats: 12, prearmOk: true, receivedAt: now,
    });
  };
  for (const [id, p] of Object.entries(positions)) report(id, p);

  const world = (): WorldState => ({
    nowMs: now,
    zones,
    units: units.map((u) => {
      // A unit with no sample is in the world but unplaced, as buildWorldState does it.
      const s = samples.get(u.sysid);
      return {
        id: u.id, name: u.name, vehicleClass: u.vehicleClass, tier: { tier: "waypoint" },
        position: s ? { lat: s.lat, lng: s.lng } : null, altRelM: s?.altRelM ?? 0,
        velocity: { e: 0, n: 0, u: 0 }, batteryPct: 90, armed: s?.armed ?? false, lastTelemetryAt: s?.receivedAt ?? 0,
        loadout: ["camera"],
      };
    }),
  });

  const executed: Order[] = [];
  let seq = 0;
  // A faithful-enough executeOrder: real plan(), every unit published.
  const execute = (async (order: Order, _env: Envelope, w: WorldState) => {
    executed.push(order);
    const targets = plan(order.command, w);
    return {
      orderId: `o${++seq}`,
      verdict: { kind: "pass", targets },
      dispatched: true,
      published: order.command.units.map((unitId) => ({ unitId, topic: "t" })),
      failed: [],
    };
  }) as unknown as typeof executeOrder;

  const sent: Array<{ verb: string; targets: { unitId: string; at: { lat: number; lng: number } | null }[] }> = [];
  const send = (async (command: Command, targets: readonly { unitId: string; at: { lat: number; lng: number } | null }[]) => {
    sent.push({ verb: command.verb, targets: [...targets] });
    return { published: [], failed: [] };
  }) as unknown as typeof dispatch;

  const fleet = new Fleet({
    pool: {} as Db,
    publisher: { publishJson: async () => {}, isConnected: () => true },
    commandPrefix: "gcs/commands",
    world: async () => world(),
    units: async () => units,
    envelope: async () => ENV,
    sample: (sysid) => samples.get(sysid) ?? null,
    now: () => now,
    execute,
    send,
  });

  const order = (command: Command): Order => ({ id: "x", command, issuedBy: { kind: "agent", agentId: "mcp:test" }, issuedAt: now });
  return {
    fleet, report, executed, sent, order,
    advance: (ms: number) => { now += ms; for (const [sysid, s] of samples) samples.set(sysid, { ...s, receivedAt: now }); },
    sysid: (id: string) => units.find((u) => u.id === id)!.sysid,
    samples,
    now: () => now,
  };
}

const A = { lat: 45.4215, lng: -75.6972 };
const B = { lat: 45.4215, lng: -75.6962 };

describe("order tracking", () => {
  test("sent → accepted on an ack → arrived when telemetry shows the goal met", async () => {
    const h = harness({ a: A });
    const dest = { lat: 45.4225, lng: -75.6972 };
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: dest }));
    expect(r.status.units[0]!.state).toBe("sent");
    expect(r.status.done).toBe(false);

    await h.fleet.tick();
    h.fleet.onAck(h.sysid("a"), { command: "DO_SET_MODE", result: "ACCEPTED" });
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("accepted");

    // Moving, close but not still: not arrived yet.
    h.report("a", { ...dest, speed: 4 });
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("accepted");

    h.report("a", dest);
    await h.fleet.tick();
    const s = h.fleet.status(r.orderId)!;
    expect(s.units[0]!.state).toBe("arrived");
    expect(s.done).toBe(true);
  });

  test("an ack that arrives before the order is registered is not lost", async () => {
    // ArduPilot refuses an ARM in ~0.4 s; a three-unit takeoff takes seconds to dispatch.
    const h = harness({ a: { ...A, alt: 0 } });
    // Not awaited yet: the refusal lands while execute() is still in flight.
    const pending = h.fleet.execute(h.order({ verb: "takeoff", units: ["a"], alt: 20 }));
    h.fleet.onStatusText(h.sysid("a"), { severity: 3, text: "PreArm: Need Position Estimate" });
    h.fleet.onAck(h.sysid("a"), { command: "COMPONENT_ARM_DISARM", result: "FAILED" });
    const r = await pending;
    const u = h.fleet.status(r.orderId)!.units[0]!;
    expect(u.state).toBe("rejected");
    expect(u.detail).toContain("Need Position Estimate");
  });

  test("a takeoff that times out says how high it got, not how far", async () => {
    const h = harness({ a: { ...A, alt: 0 } });
    const r = await h.fleet.execute(h.order({ verb: "takeoff", units: ["a"], alt: 20 }));
    h.report("a", { ...A, alt: 0, armed: false });
    h.advance(120_000);
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.detail).toBe("at 0 m, wanted 20 m — not armed");
  });

  test("ignores acks for the bridge's own housekeeping", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    await h.fleet.tick();
    h.fleet.onAck(h.sysid("a"), { command: "GET_HOME_POSITION", result: "FAILED" });
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("sent");
  });

  test("a refused ARM rejects the order, with the autopilot's reason attached", async () => {
    const h = harness({ a: { ...A, alt: 0 } });
    const r = await h.fleet.execute(h.order({ verb: "takeoff", units: ["a"], alt: 20 }));
    await h.fleet.tick();
    h.fleet.onStatusText(h.sysid("a"), { severity: 3, text: "Arm: Land mode not armable" });
    h.fleet.onAck(h.sysid("a"), { command: "COMPONENT_ARM_DISARM", result: "FAILED" });
    const u = h.fleet.status(r.orderId)!.units[0]!;
    expect(u.state).toBe("rejected");
    expect(u.detail).toContain("COMPONENT_ARM_DISARM → FAILED");
    expect(u.detail).toContain("Land mode not armable");
  });

  test("the reason is attached even when it arrives just after the refusal", async () => {
    const h = harness({ a: { ...A, alt: 0 } });
    const r = await h.fleet.execute(h.order({ verb: "takeoff", units: ["a"], alt: 20 }));
    await h.fleet.tick();
    h.fleet.onAck(h.sysid("a"), { command: "COMPONENT_ARM_DISARM", result: "FAILED" });
    h.fleet.onStatusText(h.sysid("a"), { severity: 3, text: "PreArm: GPS not healthy" });
    expect(h.fleet.status(r.orderId)!.units[0]!.detail).toContain("GPS not healthy");
  });

  test("a later order supersedes an unfinished one", async () => {
    const h = harness({ a: A });
    const first = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    const second = await h.fleet.execute(h.order({ verb: "halt", units: ["a"] }));
    expect(h.fleet.status(first.orderId)!.units[0]!.state).toBe("superseded");
    expect(h.fleet.status(first.orderId)!.done).toBe(true);
    expect(h.fleet.ownerOf("a")).toBe(second.orderId);
  });

  test("an order that already arrived stays arrived when the next one comes", async () => {
    const h = harness({ a: A });
    const dest = { lat: 45.4225, lng: -75.6972 };
    const first = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: dest }));
    h.report("a", dest);
    await h.fleet.tick();
    await h.fleet.execute(h.order({ verb: "halt", units: ["a"] }));
    expect(h.fleet.status(first.orderId)!.units[0]!.state).toBe("arrived");
  });

  test("times out when the deadline passes, saying how far short it was", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    h.advance(10 * 60_000);
    await h.fleet.tick();
    const u = h.fleet.status(r.orderId)!.units[0]!;
    expect(u.state).toBe("timeout");
    expect(u.detail).toMatch(/m short/);
  });

  test("marks a unit stale when its telemetry stops", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    const s = h.samples.get(h.sysid("a"))!;
    h.advance(5_000);
    h.samples.set(h.sysid("a"), s); // the old sample, never refreshed
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.stale).toBe(true);
  });

  test("the deadline holds while the unit is blind, then resumes", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    const frozen = h.samples.get(h.sysid("a"))!;
    // 60 s of silence, ticked through: the deadline must not run out underneath it.
    for (let i = 0; i < 60; i++) {
      h.advance(1_000);
      h.samples.set(h.sysid("a"), frozen);
      await h.fleet.tick();
    }
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("sent");
    // The link comes back and the aircraft arrives.
    h.report("a", { lat: 45.4225, lng: -75.6972 });
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("arrived");
  });

  test("an aircraft that never comes back still times out", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: { lat: 45.4225, lng: -75.6972 } }));
    const frozen = h.samples.get(h.sysid("a"))!;
    for (let i = 0; i < 400; i++) {
      h.advance(1_000);
      h.samples.set(h.sysid("a"), frozen);
      await h.fleet.tick();
    }
    const u = h.fleet.status(r.orderId)!.units[0]!;
    expect(u.state).toBe("timeout");
    expect(u.detail).toBe("telemetry lost");
  });

  test("look_at arrives when the heading matches", async () => {
    const h = harness({ a: A });
    const r = await h.fleet.execute(h.order({ verb: "look_at", units: ["a"], at: { lat: 45.4215, lng: -75.6872 } }));
    h.report("a", { ...A, heading: 30 });
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("sent");
    h.report("a", { ...A, heading: 88 });
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("arrived");
  });
});

describe("continuous orders", () => {
  test("an orbit waits for every unit to reach the ring, then circles on it", async () => {
    const h = harness({ a: A, b: B });
    const around = { lat: 45.4230, lng: -75.6967 };
    const r = await h.fleet.execute(h.order({ verb: "orbit", units: ["a", "b"], around, radius: 40 }));
    h.advance(1_500);
    await h.fleet.tick();
    expect(h.sent).toHaveLength(0); // not on the ring yet

    for (const t of r.status.units) {
      const target = (r.verdict as { targets: { unitId: string; at: { lat: number; lng: number } }[] }).targets
        .find((x) => x.unitId === t.unitId)!;
      h.report(t.unitId, target.at);
    }
    h.advance(1_500);
    await h.fleet.tick(); // both active → started
    expect(h.fleet.status(r.orderId)!.units.every((u) => u.state === "active")).toBe(true);
    expect(h.fleet.status(r.orderId)!.done).toBe(true);
    h.advance(1_500);
    await h.fleet.tick();
    expect(h.sent.length).toBeGreaterThan(0);
    for (const s of h.sent) {
      for (const t of s.targets) {
        expect(distanceMeters(around.lat, around.lng, t.at!.lat, t.at!.lng)).toBeCloseTo(40, 0);
      }
    }
  });

  test("a new order on a unit ends the orbit for it", async () => {
    const h = harness({ a: A });
    const around = { lat: 45.4230, lng: -75.6967 };
    await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around, radius: 40 }));
    expect(h.fleet.tasks()).toHaveLength(1);
    await h.fleet.execute(h.order({ verb: "halt", units: ["a"] }));
    expect(h.fleet.tasks()).toHaveLength(0);
    h.advance(70_000);
    await h.fleet.tick();
    expect(h.sent).toHaveLength(0);
  });

  test("follow re-issues the station as the leader moves", async () => {
    const h = harness({ lead: A, f: { lat: 45.4210, lng: -75.6972 } });
    await h.fleet.execute(h.order({ verb: "follow", units: ["f"], target: "lead" }));
    const moved = { lat: 45.4235, lng: -75.6972 };
    h.report("lead", moved);
    h.advance(1_500);
    await h.fleet.tick();
    const last = h.sent.at(-1)!.targets[0]!;
    const d = distanceMeters(moved.lat, moved.lng, last.at!.lat, last.at!.lng);
    expect(d).toBeGreaterThanOrEqual(5);
    expect(d).toBeLessThan(40);
  });

  test("a follow that would leave the geofence is stopped and the unit halted, through the executor", async () => {
    const h = harness({ lead: A, f: { lat: 45.4210, lng: -75.6972 } });
    const r = await h.fleet.execute(h.order({ verb: "follow", units: ["f"], target: "lead" }));
    // The leader is flown (by someone) well outside the fence.
    h.report("lead", { lat: 45.4415, lng: -75.6972 });
    h.advance(1_500);
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("stopped");
    expect(h.fleet.status(r.orderId)!.units[0]!.detail).toMatch(/geofence/);
    expect(h.executed.at(-1)!.command).toEqual({ verb: "halt", units: ["f"] });
    expect(h.fleet.tasks()).toHaveLength(0);
  });

  test("a follow whose leader vanishes from the world is stopped", async () => {
    const h = harness({ lead: A, f: { lat: 45.4210, lng: -75.6972 } });
    const r = await h.fleet.execute(h.order({ verb: "follow", units: ["f"], target: "lead" }));
    h.samples.delete(h.sysid("lead"));
    h.advance(1_500);
    await h.fleet.tick();
    expect(h.fleet.status(r.orderId)!.units[0]!.state).toBe("stopped");
    expect(h.fleet.status(r.orderId)!.units[0]!.detail).toMatch(/no_position: lead/);
    expect(h.fleet.tasks()).toHaveLength(0);
  });
});

describe("controllers", () => {
  test("an agent controls its units while its order is live, and not after", async () => {
    const h = harness({ a: A });
    const dest = { lat: 45.4225, lng: -75.6972 };
    await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: dest }));
    expect(h.fleet.controllers()).toEqual([
      expect.objectContaining({ agentId: "mcp:test", verb: "goto", units: [{ unitId: "a", state: "sent" }] }),
    ]);
    h.report("a", dest);
    await h.fleet.tick();
    expect(h.fleet.controllers()).toEqual([]);
  });

  test("a pilot order takes the unit back from the agent", async () => {
    const h = harness({ a: A });
    await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around: { lat: 45.4230, lng: -75.6967 }, radius: 40 }));
    expect(h.fleet.controllers()).toHaveLength(1);
    await h.fleet.execute({ id: "p", command: { verb: "halt", units: ["a"] }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
    expect(h.fleet.controllers()).toEqual([]);
  });
});

describe("one agent per unit", () => {
  test("an agent cannot take a unit another agent is flying", async () => {
    const h = harness({ a: A });
    await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around: { lat: 45.4230, lng: -75.6967 }, radius: 40 }));
    const other: Order = { id: "y", command: { verb: "halt", units: ["a"] }, issuedBy: { kind: "agent", agentId: "mcp:other" }, issuedAt: h.now() };
    await expect(h.fleet.execute(other)).rejects.toThrow(/units_held: a is being flown by mcp:test/);
    expect(h.executed).toHaveLength(1); // nothing sent for the refused one
  });

  test("UnitsHeld is recognisable without instanceof, for a second copy of the class", async () => {
    const h = harness({ a: A });
    await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around: { lat: 45.4230, lng: -75.6967 }, radius: 40 }));
    const other: Order = { id: "y", command: { verb: "halt", units: ["a"] }, issuedBy: { kind: "agent", agentId: "mcp:other" }, issuedAt: h.now() };
    const err = await h.fleet.execute(other).catch((e: unknown) => e);
    // What another bundle sees: same shape, different prototype.
    const foreign = Object.assign(new Error((err as Error).message), { name: "UnitsHeld", held: (err as { held: unknown }).held });
    expect(UnitsHeld.is(foreign)).toBe(true);
    expect(UnitsHeld.is(new Error("units_held: x"))).toBe(false);
  });

  test("the same agent can re-task its own units", async () => {
    const h = harness({ a: A });
    await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around: { lat: 45.4230, lng: -75.6967 }, radius: 40 }));
    await expect(h.fleet.execute(h.order({ verb: "halt", units: ["a"] }))).resolves.toBeDefined();
  });

  test("a unit is free again once the other agent's order has finished", async () => {
    const h = harness({ a: A });
    const dest = { lat: 45.4225, lng: -75.6972 };
    await h.fleet.execute(h.order({ verb: "goto", units: ["a"], at: dest }));
    h.report("a", dest);
    await h.fleet.tick();
    const other: Order = { id: "y", command: { verb: "halt", units: ["a"] }, issuedBy: { kind: "agent", agentId: "mcp:other" }, issuedAt: h.now() };
    await expect(h.fleet.execute(other)).resolves.toBeDefined();
  });
});

describe("battery watchdog", () => {
  const around = { lat: 45.4230, lng: -75.6967 };
  const lands = (h: ReturnType<typeof harness>) => h.executed.filter((o) => o.command.verb === "land");

  test("lands an airborne unit that drains below the reserve mid-orbit, and tells the agent why", async () => {
    const h = harness({ a: A });
    const orbit = await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around, radius: 40 }));
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(0);

    h.report("a", { ...A, battery: 19 });
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
    expect(h.executed.at(-1)).toMatchObject({ command: { verb: "land", units: ["a"] }, issuedBy: { kind: "watchdog" } });
    const u = h.fleet.status(orbit.orderId)!.units[0]!;
    expect(u.state).toBe("superseded");
    expect(u.detail).toMatch(/battery_watchdog: a at 19%, reserve is 20%/);
    expect(h.fleet.tasks()).toHaveLength(0);
    // Nobody is flying it any more — in particular not the agent.
    expect(h.fleet.controllers()).toEqual([]);
  });

  test("does not land the same unit again while it is landing", async () => {
    const h = harness({ a: { ...A, alt: 30 } });
    h.report("a", { ...A, alt: 30, battery: 15 });
    await h.fleet.tick();
    for (let i = 0; i < 40; i++) {
      h.advance(1_000);
      await h.fleet.tick();
    }
    expect(lands(h)).toHaveLength(1);
  });

  test("retries a landing the autopilot refused, but not every tick", async () => {
    const h = harness({ a: A });
    h.report("a", { ...A, battery: 15 });
    await h.fleet.tick();
    h.fleet.onAck(h.sysid("a"), { command: "DO_SET_MODE", result: "FAILED" });
    h.advance(1_000);
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
    h.advance(2_000);
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(2);
  });

  test("leaves alone what is not an aircraft of ours in flight below the reserve", async () => {
    const cases: Array<Parameters<ReturnType<typeof harness>["report"]>[1]> = [
      { ...A, battery: 21 },                     // above the reserve
      { ...A, battery: null },                   // battery not reported yet — not 0%
      { ...A, battery: 10, alt: 0 },             // on the ground
      { ...A, battery: 10, armed: false },       // disarmed
      { ...A, battery: 10, mode: "LAND" },       // already landing
      { ...A, battery: 10, mode: "RTL" },        // already coming home
      { ...A, battery: 2, mode: "LOITER" },      // someone on a radio has it
    ];
    for (const c of cases) {
      const h = harness({ a: A });
      h.report("a", c);
      await h.fleet.tick();
      expect(lands(h), JSON.stringify(c)).toHaveLength(0);
    }
  });

  test("ignores a battery reading from telemetry that has gone stale", async () => {
    const h = harness({ a: A });
    h.report("a", { ...A, battery: 10 });
    const s = h.samples.get(h.sysid("a"))!;
    h.advance(5_000);
    h.samples.set(h.sysid("a"), s);
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(0);
  });

  test("an operator-approved order may fly below the reserve, but never below the floor", async () => {
    const h = harness({ a: A });
    await h.fleet.execute(
      { id: "p", command: { verb: "orbit", units: ["a"], around, radius: 40 }, issuedBy: { kind: "pilot" }, issuedAt: h.now() },
      { approved: true },
    );
    h.report("a", { ...A, battery: 12 });
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(0);

    h.report("a", { ...A, battery: 4 });
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
    expect(h.executed.at(-1)!.issuedBy).toEqual({ kind: "watchdog" });
  });

  test("an unapproved pilot order is landed below the reserve like any other", async () => {
    // check() queues a pilot's order below the reserve too; flying on needs the approval.
    const h = harness({ a: A });
    await h.fleet.execute({ id: "p", command: { verb: "halt", units: ["a"] }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
    h.report("a", { ...A, battery: 18, mode: "BRAKE" });
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
  });

  test("over a parked aircraft it moves clear first, waits to get there, then lands", async () => {
    const parked = { lat: 45.42151, lng: -75.6972 }; // ~1 m from A
    const h = harness({ a: A, p: parked });
    h.report("p", { ...parked, alt: 0, armed: false, mode: "STABILIZE" });
    const orbit = await h.fleet.execute(h.order({ verb: "orbit", units: ["a"], around, radius: 40 }));
    h.report("a", { ...A, battery: 15 });
    await h.fleet.tick();

    const aside = h.executed.at(-1)!;
    expect(aside).toMatchObject({ command: { verb: "goto", units: ["a"] }, issuedBy: { kind: "watchdog" } });
    expect(lands(h)).toHaveLength(0);
    expect(h.fleet.status(orbit.orderId)!.units[0]!.detail).toMatch(/moving clear of p to land/);
    const spot = (aside.command as { at: { lat: number; lng: number } }).at;
    expect(distanceMeters(spot.lat, spot.lng, parked.lat, parked.lng)).toBeGreaterThanOrEqual(5);

    // In transit, and already past the floor from the parked one: still no landing.
    h.report("a", { lat: (A.lat + spot.lat) / 2 + 0.00004, lng: (A.lng + spot.lng) / 2, battery: 15, speed: 3 });
    h.advance(4_000);
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(0);

    h.report("a", { ...spot, battery: 14 });
    h.advance(1_000);
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
    expect(lands(h)[0]!.command.units).toEqual(["a"]);
  });

  test("a low stack: the bottom lands in place while the one above moves clear", async () => {
    const h = harness({ low: { ...A, alt: 10 }, high: { ...A, alt: 30 } });
    h.report("low", { ...A, alt: 10, battery: 15 });
    h.report("high", { ...A, alt: 30, battery: 15 });
    await h.fleet.tick();
    const verbs = h.executed.map((o) => `${o.command.verb}:${o.command.units.join(",")}`).sort();
    expect(verbs).toEqual(["goto:high", "land:low"]);
  });

  test("a low plane is sent home to land, not moved aside; it is flying in LOITER too", async () => {
    const parked = { lat: 45.42151, lng: -75.6972 };
    const h = harness({ p: A, c: parked }, { p: "fixed_wing" });
    h.report("c", { ...parked, alt: 0, armed: false, mode: "STABILIZE" });
    h.report("p", { ...A, battery: 15, mode: "LOITER" });
    await h.fleet.tick();
    expect(h.executed.map((o) => `${o.command.verb}:${o.command.units.join(",")}`)).toEqual(["land:p"]);
  });

  test("a low rover is stopped, on the ground, and not stopped again once holding", async () => {
    const h = harness({ r: { ...A, alt: 0 } }, { r: "rover" });
    h.report("r", { ...A, alt: 0, battery: 15, mode: "GUIDED" });
    await h.fleet.tick();
    expect(h.executed.map((o) => o.command.verb)).toEqual(["halt"]);
    expect(h.executed[0]!.issuedBy).toEqual({ kind: "watchdog" });
    h.report("r", { ...A, alt: 0, battery: 14, mode: "HOLD" });
    h.advance(10_000);
    await h.fleet.tick();
    expect(h.executed).toHaveLength(1);
  });

  test("a disarmed rover is left alone, whatever its battery", async () => {
    const h = harness({ r: { ...A, alt: 0 } }, { r: "rover" });
    h.report("r", { ...A, alt: 0, battery: 3, mode: "GUIDED", armed: false });
    await h.fleet.tick();
    expect(h.executed).toHaveLength(0);
  });

  test("lands every low unit in one audited order", async () => {
    const h = harness({ a: A, b: B });
    h.report("a", { ...A, battery: 15 });
    h.report("b", { ...B, battery: 3 });
    await h.fleet.tick();
    expect(lands(h)).toHaveLength(1);
    expect(lands(h)[0]!.command.units).toEqual(["a", "b"]);
  });
});

describe("survey", () => {
  const off = (north: number, east: number) => {
    const [la, lo] = movePoint(HOME.lat, HOME.lng, 0, north);
    const [lat, lng] = movePoint(la, lo, 90, east);
    return { lat, lng };
  };
  /** 120 m × 60 m, just north of home. */
  const FIELD: Zone = { id: "z", name: "Field", polygon: [off(20, -60), off(20, 60), off(80, 60), off(80, -60)] };

  /** Each tick, every surveying unit reports itself where it was last sent. */
  async function run(h: ReturnType<typeof harness>, orderId: string, first: { unitId: string; at: { lat: number; lng: number } | null }[], onTick?: (i: number, goal: Map<string, { lat: number; lng: number }>) => Promise<void>) {
    const goal = new Map(first.map((t) => [t.unitId, t.at!]));
    let seen = 0;
    for (let i = 0; i < 400; i++) {
      const onJob = new Set(h.fleet.tasks().flatMap((t) => t.units));
      for (const [id, at] of goal) if (onJob.has(id) || i === 0) h.report(id, { ...at, alt: 30 });
      h.advance(1_000);
      await h.fleet.tick();
      for (const e of h.sent.slice(seen)) if (e.verb === "survey") for (const t of e.targets) if (t.at) goal.set(t.unitId, t.at);
      seen = h.sent.length;
      await onTick?.(i, goal);
      if (h.fleet.status(orderId)!.done) break;
    }
    return h.fleet.status(orderId)!;
  }

  test("units work the lanes until every one is flown, then arrive", async () => {
    const h = harness({ a: off(10, -50), b: off(10, 50) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a", "b"], zone: "Field", alt: 30 }));
    expect(r.status.progress).toMatchObject({ done: 0, of: "lanes" });
    expect(r.status.progress!.skipped).toBeUndefined();
    expect(r.status.done).toBe(false);
    const total = r.status.progress!.total;

    let sawActive = false;
    const end = await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async () => {
      const s = h.fleet.status(r.orderId)!;
      if (s.units.every((u) => u.state === "active")) sawActive = true;
      // Still under way, it is not done — an agent waiting on it keeps waiting.
      if (s.progress!.done < total) expect(s.done).toBe(false);
    });
    expect(sawActive).toBe(true);
    expect(end.progress).toEqual({ done: total, total, of: "lanes" });
    expect(end.units.map((u) => u.state)).toEqual(["arrived", "arrived"]);
    expect(end.units[0]!.detail).toMatch(/survey complete/);
    expect(h.fleet.tasks()).toEqual([]);
  });

  test("a unit taken back mid-survey leaves its lanes to the other, and they are flown", async () => {
    const h = harness({ a: off(10, -50), b: off(90, 50) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a", "b"], zone: "Field", alt: 30 }));
    const total = r.status.progress!.total;
    let leftWith = 0;
    const end = await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async (i) => {
      if (i !== 1) return;
      leftWith = Number(/(\d+) lane/.exec(h.fleet.status(r.orderId)!.units.find((u) => u.unitId === "b")!.detail ?? "")?.[1] ?? 0);
      // The pilot takes it back and flies it off somewhere else.
      await h.fleet.execute({ id: "p", command: { verb: "goto", units: ["b"], at: off(150, 150) }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
      h.report("b", { ...off(150, 150), alt: 30 });
    });
    expect(leftWith, "b had lanes left when it was taken back").toBeGreaterThan(0);
    expect(end.progress).toEqual({ done: total, total, of: "lanes" });
    expect(end.units.find((u) => u.unitId === "b")!.state).toBe("superseded");
    expect(end.units.find((u) => u.unitId === "a")!.state).toBe("arrived");
  });

  test("a lane blocked by a unit that left and is holding on it: wait, say why, go on once clear", async () => {
    const h = harness({ a: off(10, -50), b: off(90, 50) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a", "b"], zone: "Field", alt: 30 }));
    const total = r.status.progress!.total;
    let waited = false;
    const end = await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async (i, goal) => {
      // b is halted on its lane — the one a now inherits — at the end it was flying to.
      if (i === 1) {
        await h.fleet.execute({ id: "p", command: { verb: "halt", units: ["b"] }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
        h.report("b", { ...goal.get("b")!, alt: 30 });
      }
      const a = h.fleet.status(r.orderId)!.units.find((u) => u.unitId === "a")!;
      if (/waiting — min_spacing: a would be 0.0 m from b/.test(a.detail ?? "")) {
        waited = true;
        expect(a.state).toBe("active");
        h.report("b", { ...off(150, 150), alt: 30 });
      }
    });
    expect(waited).toBe(true);
    expect(end.progress).toEqual({ done: total, total, of: "lanes" });
    expect(end.units.find((u) => u.unitId === "a")!.state).toBe("arrived");
  });

  test("a lane that stays blocked is skipped after a while, and the survey still finishes, saying so", async () => {
    const h = harness({ a: off(10, -50), b: off(90, 50) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a", "b"], zone: "Field", alt: 30 }));
    const total = r.status.progress!.total;
    const end = await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async (i, goal) => {
      if (i === 1) {
        await h.fleet.execute({ id: "p", command: { verb: "halt", units: ["b"] }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
        h.report("b", { ...goal.get("b")!, alt: 30 });
      }
    });
    expect(end.done).toBe(true);
    expect(end.progress).toEqual({ done: total - 1, total, of: "lanes", skipped: 1 });
    const a = end.units.find((u) => u.unitId === "a")!;
    expect(a.state).toBe("arrived");
    expect(a.detail).toMatch(/1 skipped — a skipped a lane: min_spacing: a would be 0.0 m from b/);
  });

  test("a unit parked mid-lane, both ends clear: the one flying that lane holds short, then skips it", async () => {
    const h = harness({ a: off(10, -50), b: off(90, 50) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a", "b"], zone: "Field", alt: 30 }));
    let held = false;
    let nearest = Infinity;
    const end = await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async (i, goal) => {
      if (i === 1) {
        // b is taken back and parked 40 m along its lane from the end it was flying to.
        await h.fleet.execute({ id: "p", command: { verb: "halt", units: ["b"] }, issuedBy: { kind: "pilot" }, issuedAt: h.now() });
        const g = goal.get("b")!;
        const [lat, lng] = movePoint(g.lat, g.lng, g.lng > HOME.lng ? 270 : 90, 40);
        h.report("b", { lat, lng, alt: 30 });
      }
      const a = h.fleet.status(r.orderId)!.units.find((u) => u.unitId === "a")!;
      if (/waiting — path: a would pass/.test(a.detail ?? "")) held = true;
      if (i > 1) {
        const pa = h.samples.get(h.sysid("a"))!;
        const pb = h.samples.get(h.sysid("b"))!;
        nearest = Math.min(nearest, distanceMeters(pa.lat, pa.lng, pb.lat, pb.lng));
      }
    });
    expect(held).toBe(true);
    expect(nearest, "a flew through b").toBeGreaterThanOrEqual(5);
    expect(end.done).toBe(true);
    expect(end.progress!.skipped).toBe(1);
    expect(end.units.find((u) => u.unitId === "a")!.detail).toMatch(/skipped a lane: path: a would pass/);
  });

  test("the agent flying a survey holds its units until it is finished", async () => {
    const h = harness({ a: off(10, 0) }, {}, [FIELD]);
    const r = await h.fleet.execute(h.order({ verb: "survey", units: ["a"], zone: "Field" }));
    await run(h, r.orderId, r.verdict.kind === "pass" ? r.verdict.targets : [], async (i) => {
      if (i === 3) expect(h.fleet.controllers().map((c) => c.verb)).toEqual(["survey"]);
    });
    expect(h.fleet.controllers()).toEqual([]);
  });
});
