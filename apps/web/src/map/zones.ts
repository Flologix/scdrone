// Which zone a point is in — for the smart right-click. Pure, like hitTest.

import type { LatLng, Zone } from "@scdrone/commands";

/** Even-odd test in degrees: exact enough at the scale of a field. */
export function pointInPolygon(p: LatLng, poly: readonly LatLng[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]!;
    const b = poly[j]!;
    if ((a.lat > p.lat) !== (b.lat > p.lat) && p.lng < ((b.lng - a.lng) * (p.lat - a.lat)) / (b.lat - a.lat) + a.lng) {
      inside = !inside;
    }
  }
  return inside;
}

/** Shoelace area in square degrees — only ever compared with another zone's. */
const areaOf = (poly: readonly LatLng[]) =>
  Math.abs(poly.reduce((s, p, i) => { const q = poly[(i + 1) % poly.length]!; return s + p.lng * q.lat - q.lng * p.lat; }, 0)) / 2;

/** The zone under a point. Where zones overlap, the smallest — the one the operator most likely meant. */
export function zoneAt(p: LatLng, zones: readonly Zone[]): Zone | null {
  let best: Zone | null = null;
  for (const z of zones) {
    if (!pointInPolygon(p, z.polygon)) continue;
    if (!best || areaOf(z.polygon) < areaOf(best.polygon)) best = z;
  }
  return best;
}
