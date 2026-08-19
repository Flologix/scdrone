"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { MapView } from "@/src/map/MapView";
import { UnitLayer } from "@/src/map/UnitLayer";
import { useSelection } from "@/src/map/useSelection";
import { useGhosts, type PendingCommand } from "@/src/map/useGhosts";
import { buildGoto, postCommand, type UnitIdMap } from "@/src/map/issueCommand";
import { useWorld } from "@/src/world/useWorld";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [map, setMap] = useState<MlMap | null>(null);
  const { store, roster, connected } = useWorld();
  const { selected, marquee, onProject } = useSelection(map);
  const [idBySysid, setIdBySysid] = useState<UnitIdMap>({});
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const [lastVerdict, setLastVerdict] = useState<{ verdict: string; detail?: string } | null>(null);

  const onReady = useCallback((m: MlMap) => setMap(m), []);

  // The map speaks sysids; the API speaks unit ids. Fetch the mapping once.
  useEffect(() => {
    void fetch("/api/command")
      .then((r) => r.json())
      .then((b: { units: Array<{ id: string; sysid: number | null }> }) => {
        const m: UnitIdMap = {};
        for (const u of b.units) if (u.sysid != null) m[u.sysid] = u.id;
        setIdBySysid(m);
      })
      .catch(() => setLastVerdict({ verdict: "error", detail: "could not load unit registry" }));
  }, []);

  const ghosts = useGhosts(store, selected, idBySysid, pending);
  const selectedSysids = useMemo(() => [...selected], [selected]);

  const send = useCallback(async (build: () => ReturnType<typeof buildGoto>) => {
    try {
      const result = await postCommand(build());
      setLastVerdict({ verdict: result.verdict, ...(result.detail ? { detail: result.detail } : {}) });
    } catch (err) {
      setLastVerdict({ verdict: "error", detail: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  // Hover previews the move; right-click commits it.
  useEffect(() => {
    if (!map) return;
    const host = map.getCanvasContainer();

    const hover = (e: MouseEvent) => {
      if (selected.size === 0) { setPending(null); return; }
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      setPending({ kind: "goto", at: { lat: ll.lat, lng: ll.lng } });
    };

    const commit = (e: MouseEvent) => {
      e.preventDefault();
      if (selected.size === 0) return;
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      void send(() => buildGoto(selectedSysids, idBySysid, { lat: ll.lat, lng: ll.lng }));
    };

    host.addEventListener("mousemove", hover);
    host.addEventListener("contextmenu", commit);
    return () => {
      host.removeEventListener("mousemove", hover);
      host.removeEventListener("contextmenu", commit);
    };
  }, [map, selected, selectedSysids, idBySysid, send]);

  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady}>
        {map ? (
          <UnitLayer
            map={map}
            store={store}
            selected={selected}
            marquee={marquee}
            ghosts={ghosts}
            onProject={onProject}
          />
        ) : null}
      </MapView>
      <div style={{ position: "absolute", top: 12, left: 12, fontFamily: "monospace", fontSize: 12, color: "#8A8F94" }}>
        {connected ? "MQTT connected" : "MQTT disconnected"} · {roster.length} units ·{" "}
        {selected.size} selected · {lastVerdict ? lastVerdict.verdict : "—"}
      </div>
    </main>
  );
}
