"use client";

import { useCallback, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { MapView } from "@/src/map/MapView";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [, setMap] = useState<MlMap | null>(null);
  const onReady = useCallback((m: MlMap) => setMap(m), []);
  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady} />
    </main>
  );
}
