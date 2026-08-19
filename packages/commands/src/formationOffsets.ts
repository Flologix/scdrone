// Formations as offsets in a body frame — the geometric heart of the system.
//
// Body axes: `e` = right (cross-track), `n` = forward (along-track), `u` = up. Index 0
// is the leader and sits at the origin for every shape that has a leader.
//
// These are pure offsets in metres. Nothing here knows about latitude, bearing, or the
// earth — `frame.ts` rotates them by yaw and anchors them at a geodetic point. That
// separation is what makes a vertical formation cost nothing extra: `stack` is just a
// shape whose offsets have a `u` component.

import type { FormationId } from "./formations.js";
import { vec3, type Vec3 } from "./vec3.js";

/**
 * Offsets for `count` units in `formation`, spaced `spacingM` apart.
 *
 * `scatterSeed` is explicit so the function stays pure — a caller following a path
 * passes the same seed every tick so the jitter does not reshuffle underneath the units.
 */
export function formationOffsets(
  formation: FormationId,
  count: number,
  spacingM: number,
  scatterSeed = 0,
): Vec3[] {
  if (count <= 0) return [];
  const s = spacingM;
  const out: Vec3[] = [];

  switch (formation) {
    case "column": {
      for (let i = 0; i < count; i++) out.push(vec3(0, -i * s, 0));
      return out;
    }

    case "sweep": {
      for (let i = 0; i < count; i++) out.push(vec3((i - (count - 1) / 2) * s, 0, 0));
      return out;
    }

    case "v": {
      out.push(vec3(0, 0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(vec3(side * row * s * 0.8, -row * s, 0));
      }
      return out;
    }

    case "wedge": {
      out.push(vec3(0, 0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(vec3(side * row * s * 0.6, -row * s * 0.9, 0));
      }
      return out;
    }

    case "echelon_left": {
      for (let i = 0; i < count; i++) out.push(vec3(-i * s * 0.7, -i * s * 0.7, 0));
      return out;
    }

    case "echelon_right": {
      for (let i = 0; i < count; i++) out.push(vec3(i * s * 0.7, -i * s * 0.7, 0));
      return out;
    }

    case "square": {
      const side = Math.ceil(Math.sqrt(count));
      for (let i = 0; i < count; i++) {
        const row = Math.floor(i / side);
        const col = i % side;
        out.push(vec3((col - (side - 1) / 2) * s, -row * s + ((side - 1) * s) / 2, 0));
      }
      return out;
    }

    case "scattered": {
      // Golden-angle spiral with a seeded radius jitter. Deterministic in `scatterSeed`.
      for (let i = 0; i < count; i++) {
        const angle = ((scatterSeed + i * 137.5) % 360) * (Math.PI / 180);
        const r = s * (0.5 + ((scatterSeed + i * 73) % 50) / 50);
        out.push(vec3(Math.sin(angle) * r, Math.cos(angle) * r, 0));
      }
      return out;
    }

    case "stack": {
      // The one formation that needs the third dimension: same ground position,
      // separated vertically. Index 0 holds the base so the lowest unit is the leader.
      for (let i = 0; i < count; i++) out.push(vec3(0, 0, i * s));
      return out;
    }
  }
}
