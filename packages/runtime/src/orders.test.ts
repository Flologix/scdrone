import { describe, expect, test } from "vitest";
import { orderLogRow } from "./orders.js";
import type { Order, Verdict } from "@scdrone/commands";

const order: Order = {
  id: "o1",
  command: { verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } },
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
};

describe("orderLogRow", () => {
  test("records a passing order with its targets", () => {
    const v: Verdict = { kind: "pass", targets: [{ unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: null }] };
    const row = orderLogRow(order, v, true);
    expect(row.verdict).toBe("pass");
    expect(row.dispatched).toBe(true);
    expect(row.targets).toHaveLength(1);
    expect(row.violations).toEqual([]);
  });

  test("records a violation with its reasons and no dispatch", () => {
    const v: Verdict = { kind: "violate", violations: [{ rule: "geofence", message: "too far" }] };
    const row = orderLogRow(order, v, false);
    expect(row.verdict).toBe("violate");
    expect(row.dispatched).toBe(false);
    expect(row.violations).toEqual([{ rule: "geofence", message: "too far" }]);
    expect(row.targets).toEqual([]);
  });

  test("records an exceeds-authority order with reasons AND targets", () => {
    // Both matter: the reasons explain the hold, the targets are what a human is
    // being asked to approve.
    const v: Verdict = {
      kind: "exceeds-authority",
      reasons: [{ rule: "battery_reserve", message: "a at 15%" }],
      targets: [{ unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: null }],
    };
    const row = orderLogRow(order, v, false);
    expect(row.verdict).toBe("exceeds-authority");
    expect(row.violations).toHaveLength(1);
    expect(row.targets).toHaveLength(1);
    expect(row.dispatched).toBe(false);
  });

  test("carries the issuer through verbatim", () => {
    const agentOrder: Order = { ...order, issuedBy: { kind: "agent", agentId: "ag1" } };
    const row = orderLogRow(agentOrder, { kind: "violate", violations: [] }, false);
    expect(row.issuedBy).toEqual({ kind: "agent", agentId: "ag1" });
  });

  test("carries the command through verbatim", () => {
    const row = orderLogRow(order, { kind: "violate", violations: [] }, false);
    expect(row.command).toEqual(order.command);
  });
});

describe("approval queueing", () => {
  const queued: Order = {
    id: "o-1",
    command: { verb: "halt", units: ["u-1"] },
    issuedBy: { kind: "agent", agentId: "a-1" },
    issuedAt: 1_000,
  };

  test("an exceeds-authority order enters the queue as pending", () => {
    const v: Verdict = {
      kind: "exceeds-authority",
      reasons: [{ rule: "battery_reserve", message: "low" }],
      targets: [],
    };
    expect(orderLogRow(queued, v, false).approval).toBe("pending");
  });

  test("a passing order is not queued", () => {
    expect(orderLogRow(queued, { kind: "pass", targets: [] }, true).approval).toBeNull();
  });

  test("a violating order is not queued — it is refused, not deferred", () => {
    // A hard-limit breach is not something an operator may wave through.
    const v: Verdict = { kind: "violate", violations: [{ rule: "alt_ceiling", message: "too high" }] };
    expect(orderLogRow(queued, v, false).approval).toBeNull();
  });
});
