// The basemap. This file is the ONLY seam between scdrone and a tile source.
//
// Today it serves Esri World Imagery — no API key, satellite imagery, and the same
// source the predecessor project uses. It requires internet, which is at odds with the
// eventual offline-AppImage goal; swapping to a local .pmtiles pack means replacing the
// `sources` block here and nothing else. The unit layer never knows the difference.

import type { StyleSpecification } from "maplibre-gl";

/**
 * Esri's template is `{z}/{y}/{x}` — **y before x**, unlike the conventional
 * `{z}/{x}/{y}`. Getting this wrong produces a map that loads tiles successfully and
 * shows the wrong part of the world, which is a memorably confusing failure.
 */
const ESRI_IMAGERY =
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";

/** Esri serves imagery to z19. Beyond that MapLibre upscales, which is what a pilot
 *  placing a marker at sub-metre precision actually wants. */
export const MAX_NATIVE_ZOOM = 19;

export const satelliteStyle: StyleSpecification = {
  version: 8,
  sources: {
    satellite: {
      type: "raster",
      tiles: [ESRI_IMAGERY],
      tileSize: 256,
      maxzoom: MAX_NATIVE_ZOOM,
      attribution:
        "Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community",
    },
  },
  layers: [
    // A painted ground beneath the imagery, so a slow tile load shows the VANTA void
    // rather than white flash.
    { id: "void", type: "background", paint: { "background-color": "#0A0A0B" } },
    { id: "satellite", type: "raster", source: "satellite" },
  ],
};
