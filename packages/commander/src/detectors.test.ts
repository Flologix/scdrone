import { describe, expect, test } from "vitest";
import type { Unit, WorldState } from "@scdrone/commands";
import { ARRIVAL_RADIUS_M, detectEvents, LOST_MS, STALE_MS } from "./detectors.js";

const HOME = { lat: -35.363262, lng: 149.165237 };

const unit = (id: string, over: Partial<Unit> = {}): Unit => ({
  id, name: id, vehicleClass: "multicopter", tier: { tier: "waypoint" },
  position: HOME, altRelM: 30, velocity: { e: 0, n: 0, u: 0 },
  batteryPct: 80, armed: true, lastTelemetryAt: 100_000,
  ...over,
});

const world = (units: Unit[], nowMs = 100_000): WorldState => ({ nowMs, units });

const NO_TARGETS = new Map<string, { lat: number; lng: number }>();

describe("battery", () => {
  test("fires when a unit crosses below the reserve", () => {
    const before = world([unit("u-1", { batteryPct: 25 })]);
    const after = world([unit("u-1", { batteryPct: 18 })]);
    const events = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(events).toContainEqual({ kind: "battery_below_reserve", units: ["u-1"] });
  });

  test("does not fire while it stays below — crossing is the event, not the state", () => {
    const before = world([unit("u-1", { batteryPct: 18 })]);
    const after = world([unit("u-1", { batteryPct: 17 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("does not fire on a tick above the reserve", () => {
    const before = world([unit("u-1", { batteryPct: 61 })]);
    const after = world([unit("u-1", { batteryPct: 60 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("groups every unit that crossed into one event", () => {
    const before = world([unit("u-1", { batteryPct: 25 }), unit("u-2", { batteryPct: 25 })]);
    const after = world([unit("u-1", { batteryPct: 10 }), unit("u-2", { batteryPct: 11 })]);
    const e = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(e).toContainEqual({ kind: "battery_below_reserve", units: ["u-1", "u-2"] });
  });
});

describe("arrival", () => {
  test("fires when a unit reaches its target", () => {
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: { lat: -35.3640, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets))
      .toContainEqual({ kind: "arrived", units: ["u-1"] });
  });

  test("does not fire while still en route", () => {
    // ~90 m away, outside the arrival radius.
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: { lat: -35.3650, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: { lat: -35.3641, lng: 149.1652 } })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets)).toEqual([]);
  });

  test("does not re-fire once already inside the radius", () => {
    const targets = new Map([["u-1", HOME]]);
    const before = world([unit("u-1", { position: HOME })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, targets)).toEqual([]);
  });

  test("a unit with no outstanding target never arrives", () => {
    const before = world([unit("u-1", { position: { lat: -35.3640, lng: 149.1652 } })]);
    const after = world([unit("u-1", { position: HOME })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("staleness and loss", () => {
  test("fires stale when telemetry ages past the threshold", () => {
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS))
      .toContainEqual({ kind: "telemetry_stale", units: ["u-1"] });
  });

  test("fires lost, not stale, once past the loss threshold", () => {
    // Escalation must not double-report: an operator seeing both would reasonably ask
    // which one is true.
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + LOST_MS + 1);
    const e = detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS);
    expect(e).toContainEqual({ kind: "unit_lost", units: ["u-1"] });
    expect(e.some((x) => x.kind === "telemetry_stale")).toBe(false);
  });

  test("does not re-fire stale every tick", () => {
    const before = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 1);
    const after = world([unit("u-1", { lastTelemetryAt: 100_000 })], 100_000 + STALE_MS + 2);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("first snapshot", () => {
  test("a null previous world produces no events", () => {
    // Everything looks like a transition on the first tick. Reporting them all would
    // wake every agent at startup for conditions that may be hours old.
    const after = world([unit("u-1", { batteryPct: 5 })]);
    expect(detectEvents(null, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });

  test("a unit that appears mid-run produces no event on its first sighting", () => {
    const before = world([unit("u-1")]);
    const after = world([unit("u-1"), unit("u-2", { batteryPct: 5 })]);
    expect(detectEvents(before, after, { batteryReservePct: 20 }, NO_TARGETS)).toEqual([]);
  });
});

describe("ARRIVAL_RADIUS_M", () => {
  test("is large enough for GPS scatter and small enough to mean arrived", () => {
    expect(ARRIVAL_RADIUS_M).toBeGreaterThanOrEqual(5);
    expect(ARRIVAL_RADIUS_M).toBeLessThanOrEqual(25);
  });
});
