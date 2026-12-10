"use client";

// Which agents are flying which units, and how to take them back.
//
// Agents are external now — anything that speaks MCP, connected at /api/mcp — so this
// panel no longer creates them. It answers the two questions that remain for an operator
// supervising by exception: what is each one doing, and how do I take it back. Taking it
// back is an ordinary pilot order (halt), which supersedes the agent's like any other.
// Connected agents that are not flying anything are listed too, as idle — otherwise an
// agent reading the fleet before its first order looks like no agent at all.

import { agentColor } from "../map/draw";
import type { ConnectedAgent, Controller } from "../world/useFleet";

export type ControllerRailProps = {
  controllers: readonly Controller[];
  /** Every connected MCP agent, flying or not. */
  agents: readonly ConnectedAgent[];
  /** unit id → display name. */
  names: Readonly<Record<string, string>>;
  onTakeBack: (unitIds: string[]) => void;
};

/** In progress looks live; holding a continuous order looks settled. */
const stateColor = (s: string) => (s === "active" ? "var(--ok)" : "var(--signal)");

const ago = (ms: number) => (ms < 60_000 ? "just now" : `${Math.floor(ms / 60_000)}m ago`);

export function ControllerRail({ controllers, agents, names, onTakeBack }: ControllerRailProps) {
  const flying = new Set(controllers.map((c) => c.agentId));
  const idle = agents.filter((a) => !flying.has(a.agentId));
  const count = flying.size + idle.length;
  const now = Date.now();
  return (
    <div className="panel" style={{ position: "static", width: 232 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between", gap: 8 }}
      >
        <span>Agents · {count}</span>
        <span style={{ color: "var(--dim)" }} title="MCP endpoint for agents">/api/mcp</span>
      </div>

      {idle.map((a) => (
        <div key={a.agentId} style={{ padding: "9px 10px", borderBottom: "1px solid var(--line)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--mono)", fontSize: 11.5 }}>
            <span className="dot" style={{ background: agentColor(a.agentId), opacity: 0.5 }} />
            <span style={{ color: "var(--paper)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {a.agentId.replace(/^mcp:/, "")}
            </span>
            <span style={{ marginLeft: "auto", color: "var(--muted)", fontSize: 10, letterSpacing: ".08em" }}>IDLE</span>
          </div>
          <div style={{ fontFamily: "var(--mono)", fontSize: 10.5, marginTop: 5, color: "var(--dim)" }}>
            connected · seen {ago(now - a.lastSeenAt)}
          </div>
        </div>
      ))}

      {count === 0 ? (
        <div style={{ padding: 10, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.5 }}>
          no agent connected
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
