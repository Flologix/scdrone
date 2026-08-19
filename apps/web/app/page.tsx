"use client";

import { useCallback, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { MapView } from "@/src/map/MapView";
import { UnitLayer } from "@/src/map/UnitLayer";
import { useSelection } from "@/src/map/useSelection";
import { useWorld } from "@/src/world/useWorld";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [map, setMap] = useState<MlMap | null>(null);
  const { store, roster, connected } = useWorld();
  const { selected, marquee, onProject } = useSelection(map);
  const onReady = useCallback((m: MlMap) => setMap(m), []);

  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady}>
        {map ? (
          <UnitLayer
            map={map}
            store={store}
            selected={selected}
            marquee={marquee}
            ghosts={[]}
            onProject={onProject}
          />
        ) : null}
      </MapView>
      <div style={{ position: "absolute", top: 12, left: 12, fontFamily: "monospace", fontSize: 12, color: "#8A8F94" }}>
        {connected ? "MQTT connected" : "MQTT disconnected"} · {roster.length} units · {selected.size} selected
      </div>
    </main>
  );
}
