"use client";

// One button per formation. Click forms up in place; shift-click arms a pending
// form-up that lands wherever the operator clicks the map next.

import { FORMATION_IDS, FORMATION_LABELS, type FormationId } from "@scdrone/commands";

export type FormationBarProps = {
  disabled: boolean;
  onFormUp: (shape: FormationId, inPlace: boolean) => void;
};

export function FormationBar({ disabled, onFormUp }: FormationBarProps) {
  return (
    <div
      className="panel"
      style={{ bottom: 12, left: "50%", transform: "translateX(-50%)", display: "flex", gap: 1, padding: 1 }}
    >
      {FORMATION_IDS.map((id) => (
        <button
          key={id}
          className="btn"
          disabled={disabled}
          title={`${FORMATION_LABELS[id]} — click to form up in place, shift-click to place it`}
          onClick={(e) => onFormUp(id, !e.shiftKey)}
        >
          {FORMATION_LABELS[id]}
        </button>
      ))}
    </div>
  );
}
