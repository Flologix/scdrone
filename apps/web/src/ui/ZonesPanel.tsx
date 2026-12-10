"use client";

// Zones: the named areas tasks target. Listed under the agents, with the one control a
// zone needs on the map — delete — and the naming step after one is drawn.

import { useState } from "react";
import type { LatLng, Zone } from "@scdrone/commands";
import type { RunningSurvey } from "../world/useFleet";

export type ZonesPanelProps = {
  zones: readonly Zone[];
  /** Surveys under way, shown on the row of the zone each is flying. */
  surveys?: readonly RunningSurvey[];
  drawing: boolean;
  /** Corners placed so far while drawing. */
  corners: number;
  /** A closed shape waiting for its name. */
  naming: readonly LatLng[] | null;
  onDraw: () => void;
  onCancel: () => void;
  onSave: (name: string) => Promise<string | null>;
  onDelete: (id: string) => void;
};

export function ZonesPanel({ zones, surveys = [], drawing, corners, naming, onDraw, onCancel, onSave, onDelete }: ZonesPanelProps) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    const n = name.trim();
    if (!n) return;
    const err = await onSave(n);
    setError(err);
    if (!err) setName("");
  };

  const mono = { fontFamily: "var(--mono)", fontSize: 11, lineHeight: 1.5 } as const;
  return (
    <div className="panel" style={{ position: "static", width: 232 }}>
      <div className="label" style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}>
        <span>Zones · {zones.length}</span>
        {!drawing && !naming ? (
          <button className="btn" style={{ padding: "0 6px", fontSize: 10 }} onClick={onDraw} title="Draw a zone (Z)">+ Draw · Z</button>
        ) : null}
      </div>

      {drawing ? (
        <div style={{ ...mono, padding: 10, color: "var(--muted)" }}>
          Click the corners{corners ? ` · ${corners} placed` : ""}.<br />
          <span style={{ color: "var(--dim)" }}>Enter to finish · Backspace undo · Esc cancel</span>
        </div>
      ) : null}

      {naming ? (
        <form style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }} onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <input
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Name it — e.g. North Field"
            style={{ ...mono, padding: "5px 7px", background: "transparent", color: "var(--paper)", border: "1px solid var(--line-strong)" }}
          />
          {error ? <span style={{ ...mono, color: "var(--crit)" }}>{error}</span> : null}
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn" type="submit" disabled={!name.trim()}>Save</button>
            <button className="btn" type="button" onClick={() => { setName(""); setError(null); onCancel(); }}>Cancel</button>
          </div>
        </form>
      ) : null}

      {zones.length === 0 && !drawing && !naming ? (
        <div style={{ ...mono, padding: 10, color: "var(--dim)" }}>
          none — draw one, then right-click it with surveyors selected
        </div>
      ) : (
        zones.map((z) => {
          const s = surveys.find((x) => x.zoneId === z.id);
          return (
          <div key={z.id} style={{ ...mono, display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", borderBottom: "1px solid var(--line)", position: "relative" }}>
            <span style={{ color: "var(--paper)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{z.name}</span>
            {s ? (
              <span style={{ color: "var(--signal)", fontSize: 10 }} title="survey under way">
                SURVEY {s.progress.done}/{s.progress.total}{s.progress.skipped ? ` · ${s.progress.skipped} skipped` : ""}
              </span>
            ) : null}
            {s ? (
              <span style={{ position: "absolute", left: 0, bottom: 0, height: 2, background: "var(--signal)", width: `${(100 * s.progress.done) / Math.max(s.progress.total, 1)}%` }} />
            ) : null}
            <button
              className="btn"
              title={`Delete ${z.name}`}
              style={{ marginLeft: "auto", padding: "0 6px", fontSize: 10 }}
              onClick={() => onDelete(z.id)}
            >
              ×
            </button>
          </div>
          );
        })
      )}
    </div>
  );
}
