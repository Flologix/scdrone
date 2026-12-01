"use client";

// The flight log: what was ordered, by whom, and what happened to it.
//
// Refusals are here too, and they matter most — "why did it NOT do that" is the question
// an operator actually asks, and until this panel existed the only answer was a psql
// prompt. Every row is a real `orders` row, so what is shown is what was recorded.

import { useEffect, useState } from "react";
import { agentColor } from "../map/draw";

export type LoggedOrder = {
  id: string;
  command: { verb: string; units: string[]; [k: string]: unknown };
  issued_by: { kind: string; agentId?: string };
  verdict: "pass" | "violate" | "exceeds-authority";
  reasons: Array<{ rule: string; message: string }>;
  dispatched: boolean;
  approval: string | null;
  issued_at: string;
};

const POLL_MS = 2_000;

export function useFlightLog() {
  const [orders, setOrders] = useState<LoggedOrder[]>([]);
  useEffect(() => {
    let live = true;
    const poll = async () => {
      try {
        const r = await fetch("/api/orders").then((x) => x.json());
        if (live) setOrders(r.orders ?? []);
      } catch {
        // A log that cannot be read is not a reason to break the map.
      }
    };
    void poll();
    const t = setInterval(() => void poll(), POLL_MS);
    return () => { live = false; clearInterval(t); };
  }, []);
  return orders;
}

/**
 * What became of the order, in the operator's terms.
 *
 * Says SENT, never "flown". `dispatched` means the command was published to the vehicle's
 * topic — not that the vehicle accepted it. The two genuinely differ: ArduPilot rejects
 * NAV_TAKEOFF outright when it is already airborne, so an order can be approved, sent,
 * and binned by the autopilot while this log calls it a success. Confirmation would need
 * the bridge to publish COMMAND_ACK back onto the telemetry path; until it does, this
 * column is honest about being the last thing WE know rather than the last thing that
 * happened.
 */
function outcome(o: LoggedOrder): { text: string; color: string } {
  if (o.verdict === "violate") return { text: "refused", color: "var(--crit)" };
  if (o.verdict === "exceeds-authority") {
    if (o.approval === "pending") return { text: "awaiting approval", color: "var(--signal)" };
    if (o.approval === "refused") return { text: "refused by operator", color: "var(--crit)" };
    return o.dispatched
      ? { text: "approved · sent", color: "var(--ok)" }
      : { text: "needed approval", color: "var(--signal)" };
  }
  return o.dispatched
    ? { text: "sent", color: "var(--ok)" }
    : { text: "passed · not sent", color: "var(--crit)" };
}

/** `{verb:"move",bearingDeg:0,distanceM:120}` → `move 120 m @ 0°`. */
function describe(c: LoggedOrder["command"]): string {
  const n = c.units.length;
  const who = `${n} unit${n === 1 ? "" : "s"}`;
  if (c.verb === "move") return `move ${c.distanceM} m @ ${c.bearingDeg}° · ${who}`;
  if (c.verb === "form_up") return `form_up ${String(c.shape)} · ${who}`;
  if (c.verb === "takeoff") return `takeoff ${c.alt} m · ${who}`;
  if (c.verb === "goto") return `goto${c.alt != null ? ` ${c.alt} m` : ""} · ${who}`;
  return `${c.verb} · ${who}`;
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour12: false });

export type FlightLogProps = { orders: readonly LoggedOrder[] };

export function FlightLog({ orders }: FlightLogProps) {
  const [open, setOpen] = useState(false);

  return (
    <div className="panel" style={{ position: "static", width: 320 }}>
      <button
        onClick={() => setOpen((v) => !v)}
        className="label"
        style={{
          width: "100%", padding: "8px 10px", background: "none", border: 0,
          borderBottom: open ? "1px solid var(--line)" : 0, textAlign: "left",
          cursor: "pointer", display: "flex", justifyContent: "space-between",
        }}
      >
        <span>Flight log · {orders.length}</span>
        <span style={{ color: "var(--dim)" }}>{open ? "hide" : "show"}</span>
      </button>

      {open ? (
        <div style={{ maxHeight: 260, overflowY: "auto" }}>
          {orders.length === 0 ? (
            <div style={{ padding: 10, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11 }}>
              no orders yet
            </div>
          ) : (
            orders.map((o) => {
              const r = outcome(o);
              return (
                <div key={o.id} style={{ padding: "7px 10px", borderBottom: "1px solid var(--line)" }}>
                  <div style={{ display: "flex", gap: 7, alignItems: "baseline", fontFamily: "var(--mono)", fontSize: 11 }}>
                    <span style={{ color: "var(--dim)", fontVariantNumeric: "tabular-nums" }}>{clock(o.issued_at)}</span>
                    {o.issued_by.agentId ? (
                      <span className="dot" style={{ background: agentColor(o.issued_by.agentId), alignSelf: "center" }} />
                    ) : (
                      <span style={{ color: "var(--dim)", fontSize: 9.5, letterSpacing: ".1em" }}>{o.issued_by.kind.toUpperCase()}</span>
                    )}
                    <span style={{ marginLeft: "auto", color: r.color, fontSize: 9.5, letterSpacing: ".06em" }}>
                      {r.text.toUpperCase()}
                    </span>
                  </div>
                  <div style={{ fontFamily: "var(--mono)", fontSize: 11.5, color: "var(--paper)", marginTop: 3 }}>
                    {describe(o.command)}
                  </div>
                  {o.reasons.length > 0 ? (
                    <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--muted)", marginTop: 3, lineHeight: 1.45 }}>
                      {o.reasons[0]!.message}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
          <div
            style={{
              padding: "7px 10px", fontFamily: "var(--mono)", fontSize: 9.5,
              color: "var(--dim)", lineHeight: 1.5,
            }}
          >
            Sent means published to the vehicle. The autopilot can still refuse it — check
            the aircraft, not this column.
          </div>
        </div>
      ) : null}
    </div>
  );
}
