"use client";

// The unit roster. Reads the 2 Hz snapshot from useWorld, never the render store — a
// list of names does not need to keep pace with the canvas.
//
// State colour comes from the same `unitColor` the canvas uses, so the panel and the
// map can never disagree about whether a unit is healthy.

import { unitColor } from "../map/draw";
import type { RosterEntry } from "../world/useWorld";

export type RosterProps = {
  roster: readonly RosterEntry[];
  selected: ReadonlySet<number>;
  onSelect: (sysid: number, additive: boolean) => void;
  /** sysid → roles from its loadout (roles.ts): "surveyor"… */
  roles?: Readonly<Record<number, readonly string[]>>;
};

export function Roster({ roster, selected, onSelect, roles = {} }: RosterProps) {
  return (
    // Positioned by the left rail in page.tsx, not by itself, so the agent panel can sit
    // directly beneath it without two components racing to own the same corner.
    <div className="panel" style={{ position: "static", width: 232 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between", alignItems: "center" }}
      >
        <span>Units · {roster.length}</span>
        <a
          href="/fleet"
          style={{ color: "var(--muted)", textDecoration: "none", borderBottom: "1px solid var(--line-strong)" }}
          title="Add or remove aircraft, and see how to connect them"
        >
          Fleet
        </a>
      </div>
      {roster.length === 0 ? (
        <div style={{ padding: "10px", color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11 }}>
          no telemetry
        </div>
      ) : (
        roster.map((u) => (
          <button
            key={u.sysid}
            className={`row${selected.has(u.sysid) ? " sel" : ""}`}
            style={{ width: "100%", background: "none", border: 0, borderBottom: "1px solid var(--line)", textAlign: "left", cursor: "pointer", color: "inherit" }}
            onClick={(e) => onSelect(u.sysid, e.shiftKey)}
          >
            <span
              className="dot"
              style={{ background: unitColor({ stale: u.stale, armed: u.armed, batteryPct: u.batteryPct }) }}
            />
            <span style={{ width: 26 }}>{u.sysid}</span>
            {/* What kind of vehicle when it is not the multicopter everyone assumes, else
                its role from what it carries (SVY can survey). One column: the row is full. */}
            {u.vehicleClass === "fixed_wing" || u.vehicleClass === "rover" ? (
              <span style={{ width: 34, color: "var(--dim)", fontSize: 9.5, letterSpacing: ".06em" }} title={(roles[u.sysid] ?? []).join(", ")}>
                {u.vehicleClass === "fixed_wing" ? "PLANE" : "ROVER"}
              </span>
            ) : (
              <span style={{ width: 34, color: "var(--signal)", fontSize: 9.5, letterSpacing: ".06em" }} title={(roles[u.sysid] ?? []).join(", ")}>
                {(roles[u.sysid] ?? []).includes("surveyor") ? "SVY" : ""}
              </span>
            )}
            <span style={{ width: 52, color: "var(--muted)" }}>
              {u.altRelM == null ? "—" : `${Math.round(u.altRelM)} m`}
            </span>
            <span style={{ width: 40, color: "var(--muted)" }}>
              {u.batteryPct == null ? "—" : `${u.batteryPct}%`}
            </span>
            <span style={{ color: "var(--dim)", fontSize: 10 }}>{u.stale ? "STALE" : u.mode ?? ""}</span>
          </button>
        ))
      )}
    </div>
  );
}
