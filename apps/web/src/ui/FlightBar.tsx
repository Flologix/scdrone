"use client";

// Getting airborne, stopping, and coming down.
//
// Separate from the formation bar on purpose: those rearrange a group that is already
// flying, these change whether it is flying at all. Mixing them would put LAND one pixel
// from ARROWHEAD, which is the kind of adjacency that eventually costs an aircraft.

import { useState } from "react";

export type FlightBarProps = {
  disabled: boolean;
  /**
   * Whether every selected unit is already flying.
   *
   * This changes what the altitude box means, and it has to. `takeoff` is a ground-to-air
   * transition, not an altitude command — ArduPilot answers NAV_TAKEOFF with FAILED when
   * the aircraft is already up, so an altitude typed here while flying used to do nothing
   * at all and report success. Airborne, the same box commands a climb or descent.
   */
  airborne: boolean;
  onTakeoff: (altM: number) => void;
  /** Hold station, change height. */
  onSetAltitude: (altM: number) => void;
  onHalt: () => void;
  onLand: () => void;
};

/** Sensible default for a demo field: above the trees, well under the 120 m ceiling. */
const DEFAULT_ALT_M = 30;

export function FlightBar({ disabled, airborne, onTakeoff, onSetAltitude, onHalt, onLand }: FlightBarProps) {
  const [alt, setAlt] = useState(DEFAULT_ALT_M);

  return (
    <div
      className="panel"
      // Bottom-right: the status readout owns bottom-left and the formation bar is centred,
      // so this is the free corner. Also puts the controls that change flight state as far
      // from the ones that only rearrange it as the layout allows.
      style={{ bottom: 12, right: 12, display: "flex", alignItems: "stretch", gap: 1, padding: 1 }}
    >
      <button
        className="btn"
        disabled={disabled}
        title={
          airborne
            ? "Hold position and change to the set altitude"
            : "Arm and climb to the set altitude"
        }
        onClick={() => (airborne ? onSetAltitude(alt) : onTakeoff(alt))}
      >
        {airborne ? "Go to alt" : "Take off"}
      </button>

      <label
        style={{
          display: "flex", alignItems: "center", gap: 6, padding: "0 9px",
          border: "1px solid var(--line-strong)", borderLeft: 0, borderRight: 0,
        }}
      >
        <input
          type="number"
          min={1}
          max={120}
          value={alt}
          disabled={disabled}
          aria-label="Takeoff altitude in metres"
          onChange={(e) => setAlt(Number(e.target.value))}
          style={{
            width: 46, background: "transparent", border: 0, color: "var(--paper)",
            fontFamily: "var(--mono)", fontSize: 12, textAlign: "right",
            fontVariantNumeric: "tabular-nums",
          }}
        />
        <span style={{ fontFamily: "var(--mono)", fontSize: 10.5, color: "var(--dim)" }}>m</span>
      </label>

      <button className="btn" disabled={disabled} title="Stop and hold position" onClick={onHalt}>
        Halt
      </button>
      <button className="btn" disabled={disabled} title="Descend and land" onClick={onLand}>
        Land
      </button>
    </div>
  );
}
