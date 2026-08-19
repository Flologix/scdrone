"use client";

// Status line. Deliberately terse: connection, selection size, and what the last
// command actually did — the three things an operator checks before acting again.

export type ReadoutProps = {
  connected: boolean;
  selectedCount: number;
  lastVerdict: { verdict: string; detail?: string } | null;
};

export function Readout({ connected, selectedCount, lastVerdict }: ReadoutProps) {
  const verdictColor =
    lastVerdict == null ? "var(--dim)"
    : lastVerdict.verdict === "pass" ? "var(--ok)"
    : "var(--crit)";
  return (
    <div className="panel" style={{ bottom: 12, left: 12, padding: "8px 12px", minWidth: 232 }}>
      <div className="label">Status</div>
      <div style={{ fontFamily: "var(--mono)", fontSize: 12, marginTop: 4 }}>
        <span style={{ color: connected ? "var(--ok)" : "var(--crit)" }}>
          {connected ? "MQTT LIVE" : "MQTT DOWN"}
        </span>
        <span style={{ color: "var(--dim)" }}> · </span>
        <span>{selectedCount} selected</span>
      </div>
      {lastVerdict ? (
        <div style={{ fontFamily: "var(--mono)", fontSize: 11, marginTop: 6, color: verdictColor }}>
          {lastVerdict.verdict}
          {lastVerdict.detail ? (
            <div style={{ color: "var(--muted)", marginTop: 2, maxWidth: 320 }}>{lastVerdict.detail}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
