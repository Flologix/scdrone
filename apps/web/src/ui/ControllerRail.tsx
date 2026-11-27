"use client";

// Which agents are flying which units, and how to take them back.
//
// Agents are external now — anything that speaks MCP, connected at /api/mcp — so this
// panel no longer creates them. It answers the two questions that remain for an operator
// supervising by exception: what is each one doing, and how do I take it back. Taking it
// back is an ordinary pilot order (halt), which supersedes the agent's like any other.

import { agentColor } from "../map/draw";
import type { Controller } from "../world/useFleet";

export type ControllerRailProps = {
  controllers: readonly Controller[];
  /** unit id → display name. */
  names: Readonly<Record<string, string>>;
  onTakeBack: (unitIds: string[]) => void;
};

/** In progress looks live; holding a continuous order looks settled. */
const stateColor = (s: string) => (s === "active" ? "var(--ok)" : "var(--signal)");

export function ControllerRail({ controllers, names, onTakeBack }: ControllerRailProps) {
  return (
    <div className="panel" style={{ position: "static", width: 232 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between", gap: 8 }}
      >
        <span>Agents · {controllers.length}</span>
        <span style={{ color: "var(--dim)" }} title="MCP endpoint for agents">/api/mcp</span>
      </div>

      {controllers.length === 0 ? (
        <div style={{ padding: 10, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.5 }}>
          no agent is flying anything
        </div>
      ) : (
        controllers.map((c) => (
          <div key={c.orderId} style={{ padding: "9px 10px", borderBottom: "1px solid var(--line)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--mono)", fontSize: 11.5 }}>
              <span className="dot" style={{ background: agentColor(c.agentId) }} />
              <span style={{ color: "var(--paper)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {c.agentId.replace(/^mcp:/, "")}
              </span>
              <span style={{ marginLeft: "auto", color: "var(--muted)", fontSize: 10, letterSpacing: ".08em" }}>
                {c.verb.toUpperCase()}
              </span>
            </div>
            <div style={{ fontFamily: "var(--mono)", fontSize: 10.5, marginTop: 5, lineHeight: 1.6 }}>
              {c.units.map((u) => (
                <div key={u.unitId} style={{ display: "flex", justifyContent: "space-between" }}>
                  <span style={{ color: "var(--muted)" }}>{names[u.unitId] ?? u.unitId.slice(0, 8)}</span>
                  <span style={{ color: stateColor(u.state) }}>{u.state}</span>
                </div>
              ))}
            </div>
            <button className="btn" onClick={() => onTakeBack(c.units.map((u) => u.unitId))} style={{ marginTop: 8 }}>
              Take back
            </button>
          </div>
        ))
      )}
    </div>
  );
}
