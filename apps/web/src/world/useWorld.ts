"use client";

// The ONLY bridge between the world store and React.
//
// It exposes the store itself (for the render loop, which reads it every frame without
// re-rendering anything) plus a low-frequency roster snapshot for chrome. The roster
// updates at 2 Hz, not 60 — a list of unit names does not need to keep pace with the
// canvas.

import type { VehicleClass } from "@scdrone/commands";
import { useEffect, useRef, useState } from "react";
import { startTelemetryFeed } from "./telemetryFeed";
import { WorldStore } from "./worldStore";

export type RosterEntry = {
  sysid: number;
  altRelM: number | null;
  batteryPct: number | null;
  armed: boolean;
  mode: string | null;
  stale: boolean;
  /** As the vehicle reports itself; null until its heartbeat has been seen. */
  vehicleClass: VehicleClass | null;
};

const ROSTER_HZ = 2;

export function useWorld() {
  const storeRef = useRef<WorldStore>(null as unknown as WorldStore);
  if (!storeRef.current) storeRef.current = new WorldStore();
  const [connected, setConnected] = useState(false);
  const [roster, setRoster] = useState<RosterEntry[]>([]);

  useEffect(() => {
    let handle: { stop: () => void } | null = null;
    let cancelled = false;
    void startTelemetryFeed(storeRef.current, setConnected).then((h) => {
      if (cancelled) h.stop();
      else handle = h;
    });

    const tick = setInterval(() => {
      const now = Date.now();
      const store = storeRef.current;
      setRoster(
        store.sysids().sort((a, b) => a - b).map((sysid) => {
          const s = store.get(sysid)!;
          return {
            sysid,
            altRelM: s.altRelM,
            batteryPct: s.batteryPct,
            armed: s.armed,
            mode: s.mode,
            vehicleClass: s.vehicleClass ?? null,
            stale: store.isStale(sysid, now),
          };
        }),
      );
    }, 1000 / ROSTER_HZ);

    return () => {
      cancelled = true;
      handle?.stop();
      clearInterval(tick);
    };
  }, []);

  return { store: storeRef.current, roster, connected };
}
