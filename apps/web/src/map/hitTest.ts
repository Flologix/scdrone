// Screen-space hit testing. Pure — no DOM, no map, just points and rectangles.
//
// Units are tested in screen space rather than geographic space on purpose: a marquee
// is a rectangle the operator drew on their screen, and at low zoom a screen rectangle
// is a wildly non-rectangular region on the ground. Testing where they actually pointed
// is both simpler and correct.
//
// A linear scan is fine to a few thousand units — a spatial index goes in only when a
// profile says so, not before.

export type ScreenPoint = { id: string; x: number; y: number };
export type Rect = { x1: number; y1: number; x2: number; y2: number };

export function normaliseRect(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    x1: Math.min(x1, x2),
    y1: Math.min(y1, y2),
    x2: Math.max(x1, x2),
    y2: Math.max(y1, y2),
  };
}

/** Ids of every point inside the rectangle, boundary inclusive, in input order. */
export function inMarquee(points: readonly ScreenPoint[], r: Rect): string[] {
  const out: string[] = [];
  for (const p of points) {
    if (p.x >= r.x1 && p.x <= r.x2 && p.y >= r.y1 && p.y <= r.y2) out.push(p.id);
  }
  return out;
}

/** The nearest point within `radiusPx`, or null. Radius is inclusive. */
export function nearestWithin(
  points: readonly ScreenPoint[],
  x: number,
  y: number,
  radiusPx: number,
): string | null {
  let best: string | null = null;
  let bestD = Infinity;
  for (const p of points) {
    const d = Math.hypot(p.x - x, p.y - y);
    if (d <= radiusPx && d < bestD) {
      bestD = d;
      best = p.id;
    }
  }
  return best;
}
