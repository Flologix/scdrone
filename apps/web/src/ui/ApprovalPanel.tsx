"use client";

// Supervise by exception: the only chrome that demands attention, and only when something
// is actually waiting. It renders nothing at all when the queue is empty — a panel that is
// always present stops being read.

import { agentColor } from "../map/draw";
import type { PendingApproval } from "../world/useAgents";

export type ApprovalPanelProps = {
  pending: readonly PendingApproval[];
  onDecide: (orderId: string, decision: "approve" | "refuse") => void;
};

export function ApprovalPanel({ pending, onDecide }: ApprovalPanelProps) {
  if (pending.length === 0) return null;

  return (
    // Positioned by the right rail, which keeps it clear of the attribution strip.
    <div className="panel" style={{ position: "static", width: 320 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", color: "var(--signal)" }}
      >
        Awaiting approval · {pending.length}
      </div>
      {pending.map((p) => (
        <div key={p.id} style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)" }}>
          <div style={{ fontFamily: "var(--mono)", fontSize: 12, display: "flex", alignItems: "center", gap: 6 }}>
            {p.issued_by.agentId ? (
              <span className="dot" style={{ background: agentColor(p.issued_by.agentId) }} />
            ) : null}
            <span>{p.command.verb}</span>
            <span style={{ color: "var(--dim)" }}>{p.command.units.length} unit(s)</span>
          </div>
          {p.reasons.map((r, i) => (
            <div key={i} style={{ fontFamily: "var(--mono)", fontSize: 10.5, color: "var(--muted)", marginTop: 4 }}>
              {r.message}
            </div>
          ))}
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <button className="btn" onClick={() => onDecide(p.id, "approve")}>Approve</button>
            <button className="btn" onClick={() => onDecide(p.id, "refuse")}>Refuse</button>
          </div>
        </div>
      ))}
    </div>
  );
}
