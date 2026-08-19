"use client";

// MapLibre instance and camera. Owns no unit state — it exposes the map object so the
// canvas layer can project lat/lng to screen pixels on every frame.

import { useEffect, useRef, useState } from "react";
import maplibregl, { type Map as MlMap } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { satelliteStyle } from "./style";

export type MapViewProps = {
  center: [number, number];
  zoom?: number;
  /** Called once the map is ready. The canvas layer needs this to project. */
  onReady: (map: MlMap) => void;
  children?: React.ReactNode;
};

export function MapView({ center, zoom = 18, onReady, children }: MapViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MlMap | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!hostRef.current || mapRef.current) return;
    const map = new maplibregl.Map({
      container: hostRef.current,
      style: satelliteStyle,
      center,
      zoom,
      // Rotation is off: a rotating north breaks the formation bearing readout for no
      // operational gain. Pinch-zoom stays — `touchZoomRotate: false` would kill both,
      // so rotation is disabled on the handler instead of at the option.
      dragRotate: false,
      pitchWithRotate: false,
      // Attribution to the top-right: the roster owns the top-left and the whole bottom
      // strip belongs to the status readout and the formation bar, which a 511px-wide
      // attribution bar would otherwise sit on top of and truncate.
      attributionControl: false,
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.AttributionControl({ compact: true }), "top-right");
    mapRef.current = map;
    map.on("load", () => {
      setReady(true);
      onReady(map);
    });
    return () => {
      map.remove();
      mapRef.current = null;
    };
    // Deliberately mount-once: re-creating the map on prop change would tear down the
    // canvas layer and lose the render loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div style={{ position: "absolute", inset: 0 }}>
      <div ref={hostRef} style={{ position: "absolute", inset: 0 }} />
      {ready ? children : null}
    </div>
  );
}
