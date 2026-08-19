"use client";

// Delegating, and watching what happens next.
//
// Supervising by exception only works if the exception is visible, and until this panel
// existed an agent could only be created and inspected over the control port — which is
// to say, not at all by an operator. Everything here answers one of three questions: what
// did I hand over, what is it doing, and how do I take it back.

import { useState } from "react";
import { agentColor } from "../map/draw";
import type { AgentSummary } from "../world/useAgents";

export type AgentRailProps = {
  agents: readonly AgentSummary[];
  /** The model behind every agent. Shown because "what is flying my aircraft" should
   *  not require reading a config file. */
  model: string | null;
  /** How many units the operator has selected — what would be delegated. */
  selectedCount: number;
  onDelegate: (objective: string) => void;
  onRelease: (agentId: string) => void;
};

/** Colour for the agent's own state. Errors have to look like errors. */
const stateColor = (s: string) =>
  s === "error" ? "var(--crit)"
  : s === "satisfied" ? "var(--ok)"
  : s === "ended" ? "var(--dim)"
  : "var(--signal)";

export function AgentRail({ agents, model, selectedCount, onDelegate, onRelease }: AgentRailProps) {
  const [objective, setObjective] = useState("");
  const live = agents.filter((a) => a.state !== "ended");
  const canDelegate = selectedCount > 0 && objective.trim().length > 0;

  const submit = () => {
    if (!canDelegate) return;
    onDelegate(objective.trim());
    setObjective("");
  };

  return (
    <div className="panel" style={{ position: "static", width: 232 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between", gap: 8 }}
      >
        <span>Agents · {live.length}</span>
        <span
          style={{ color: "var(--dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 130 }}
          title={model ?? "commander unreachable"}
        >
          {model ? model.split("/").pop() : "no model"}
        </span>
      </div>

      <div style={{ padding: "10px", borderBottom: "1px solid var(--line)" }}>
        <textarea
          value={objective}
          onChange={(e) => setObjective(e.target.value)}
          onKeyDown={(e) => {
            // Enter sends; newlines are not useful in a one-line objective.
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
          }}
          rows={2}
          placeholder={
            selectedCount > 0
              ? "Objective — e.g. fly 120 m north and hold"
              : "Select units on the map first"
          }
          aria-label="Objective for the selected units"
          style={{
            width: "100%", background: "var(--ink-0)", border: "1px solid var(--line)",
            color: "var(--paper)", fontFamily: "var(--mono)", fontSize: 11.5,
            padding: "6px 7px", resize: "none", lineHeight: 1.5,
          }}
        />
        <button
          className="btn"
          disabled={!canDelegate}
          onClick={submit}
          style={{ width: "100%", marginTop: 7 }}
          title="Hand the selected units to a new agent"
        >
          Delegate {selectedCount > 0 ? `${selectedCount} unit${selectedCount > 1 ? "s" : ""}` : ""}
        </button>
        <div style={{ fontFamily: "var(--mono)", fontSize: 9.5, color: "var(--dim)", marginTop: 6, lineHeight: 1.5 }}>
          Name a fixed reference. &ldquo;80 m north of where you are now&rdquo; is satisfied by
          no position, and the agent will keep going.
        </div>
      </div>

      {live.length === 0 ? (
        <div style={{ padding: 10, color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11 }}>
          nothing delegated
        </div>
      ) : (
        live.map((a) => {
          const last = a.history?.[a.history.length - 1];
          return (
            <div key={a.id} style={{ padding: "9px 10px", borderBottom: "1px solid var(--line)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, fontFamily: "var(--mono)", fontSize: 11.5 }}>
                <span className="dot" style={{ background: agentColor(a.id) }} />
                <span style={{ color: "var(--muted)" }}>{a.units.length} unit{a.units.length === 1 ? "" : "s"}</span>
                <span style={{ marginLeft: "auto", color: stateColor(a.state), fontSize: 10, letterSpacing: ".08em" }}>
                  {a.state.toUpperCase()}
                </span>
              </div>

              <div style={{ fontSize: 11.5, color: "var(--paper)", marginTop: 5, lineHeight: 1.45 }}>
                {a.objective}
              </div>

              {last ? (
                <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--muted)", marginTop: 5, lineHeight: 1.5 }}>
                  woke on {last.woken_by.split(":")[0]} ·{" "}
                  {last.orders.length > 0 ? last.orders.map(readableOrder).join(", ") : "no order"}
                </div>
              ) : null}

              {a.state === "error" && a.notes.length > 0 ? (
                <div style={{ fontFamily: "var(--mono)", fontSize: 10, color: "var(--crit)", marginTop: 5, lineHeight: 1.5 }}>
                  {a.notes.join(" ").slice(0, 160)}
                </div>
              ) : null}

              <button className="btn" onClick={() => onRelease(a.id)} style={{ marginTop: 8 }}>
                Release
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

/** `move:{"bearingDeg":0,"distanceM":120}` reads better as `move 120 m @ 0°`. */
function readableOrder(key: string): string {
  const [verb, rest] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
  try {
    const a = JSON.parse(rest) as { bearingDeg?: number; distanceM?: number; shape?: string };
    if (a.distanceM != null) return `${verb} ${a.distanceM} m @ ${a.bearingDeg ?? 0}°`;
    if (a.shape) return `${verb} ${a.shape}`;
  } catch {
    // A key we cannot parse is still worth showing raw.
  }
  return verb || key;
}
