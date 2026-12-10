// Drawing primitives for the unit layer. Pure functions over a 2D context.
//
// Colour is a signal here, never decoration — the VANTA rule, and a functional
// constraint: the chrome stays monochrome so these states are the only colour on
// screen and read at a glance.

import type { VehicleClass } from "@scdrone/commands";

/** VANTA tokens, plus a per-state ramp for units. */
export const UNIT_COLORS = {
  /** Armed, healthy, reporting. */
  nominal: "#4E9B6E",
  /** Connected but disarmed — present, not flying. */
  idle: "#8A8F94",
  /** Below battery reserve, or battery unknown. */
  critical: "#C4442A",
  /** Telemetry gone stale. Overrides everything: we do not know its state. */
  lost: "#5C6066",
  /** Selection ring and ghost slots. */
  signal: "#E8A33D",
  trail: "#3A3E43",
} as const;

export type UnitState = { stale: boolean; armed: boolean; batteryPct: number | null };

/** Battery below this reads as critical, matching the envelope's default reserve. */
const BATTERY_RESERVE_PCT = 20;

export function unitColor(s: UnitState): string {
  // Order matters. Staleness first: a unit we cannot see is not "nominal" regardless of
  // what it last told us. Then battery, because it outranks armed state operationally.
  if (s.stale) return UNIT_COLORS.lost;
  if (s.batteryPct == null || s.batteryPct < BATTERY_RESERVE_PCT) return UNIT_COLORS.critical;
  return s.armed ? UNIT_COLORS.nominal : UNIT_COLORS.idle;
}

/**
 * A unit marker, pointing along its heading. The shape says what kind of vehicle it is —
 * colour stays reserved for state: a chevron for a multicopter, a swept-wing silhouette
 * for a fixed-wing aircraft, a box with a heading notch for a ground vehicle. With no
 * heading: a dot, a diamond, a square.
 */
export function drawUnit(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  headingDeg: number | null,
  color: string,
  selected: boolean,
  vehicleClass: VehicleClass = "multicopter",
): void {
  if (selected) {
    ctx.strokeStyle = UNIT_COLORS.signal;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 13, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.fillStyle = color;
  if (headingDeg == null) {
    ctx.beginPath();
    if (vehicleClass === "rover") ctx.rect(x - 4.5, y - 4.5, 9, 9);
    else if (vehicleClass === "fixed_wing") { ctx.moveTo(x, y - 6); ctx.lineTo(x + 6, y); ctx.lineTo(x, y + 6); ctx.lineTo(x - 6, y); ctx.closePath(); }
    else ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // Nose along the heading. Compass degrees: 0 = up (north) on screen; +x is the nose.
  const rad = (headingDeg - 90) * (Math.PI / 180);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rad);
  ctx.beginPath();
  if (vehicleClass === "fixed_wing") {
    // Fuselage, swept wings, tailplane.
    ctx.moveTo(11, 0);
    ctx.lineTo(3, 1.6); ctx.lineTo(-1, 9); ctx.lineTo(-4, 9); ctx.lineTo(-2, 1.6);
    ctx.lineTo(-7, 1.4); ctx.lineTo(-9, 4.5); ctx.lineTo(-10.5, 4.5); ctx.lineTo(-9.5, 0);
    ctx.lineTo(-10.5, -4.5); ctx.lineTo(-9, -4.5); ctx.lineTo(-7, -1.4);
    ctx.lineTo(-2, -1.6); ctx.lineTo(-4, -9); ctx.lineTo(-1, -9); ctx.lineTo(3, -1.6);
    ctx.closePath();
  } else if (vehicleClass === "rover") {
    // A body with a notch cut into its front edge, so the heading reads.
    ctx.moveTo(8, -5); ctx.lineTo(8, -1.5); ctx.lineTo(5, 0); ctx.lineTo(8, 1.5); ctx.lineTo(8, 5);
    ctx.lineTo(-7, 5); ctx.lineTo(-7, -5);
    ctx.closePath();
  } else {
    ctx.moveTo(9, 0);
    ctx.lineTo(-6, 6);
    ctx.lineTo(-3, 0);
    ctx.lineTo(-6, -6);
    ctx.closePath();
  }
  ctx.fill();
  ctx.restore();
}

/** A translucent destination slot, drawn before the operator commits. */
export function drawGhost(ctx: CanvasRenderingContext2D, x: number, y: number): void {
  ctx.strokeStyle = UNIT_COLORS.signal;
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  ctx.strokeRect(x - 6, y - 6, 12, 12);
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

/** The line from a unit to where it has been ordered. */
export function drawOrderLine(
  ctx: CanvasRenderingContext2D,
  x1: number, y1: number, x2: number, y2: number,
): void {
  ctx.strokeStyle = UNIT_COLORS.signal;
  ctx.globalAlpha = 0.35;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

/** The marquee rectangle. */
export function drawMarquee(
  ctx: CanvasRenderingContext2D,
  x1: number, y1: number, x2: number, y2: number,
): void {
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  ctx.fillStyle = "rgba(232,163,61,0.08)";
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = UNIT_COLORS.signal;
  ctx.lineWidth = 1;
  ctx.strokeRect(x + 0.5, y + 0.5, w, h);
}

/** Ownership halos. Deliberately disjoint from the unit-state ramp above: a unit's health
 *  and its owner are different questions and must stay separable at a glance. Ported in
 *  spirit from FLAI's swarmColors.ts. */
export const AGENT_COLORS = [
  "#5B8DEF", "#B06FD8", "#3FA9A0", "#D98032", "#C05A7A", "#7A9A3C",
] as const;

/** Stable id → colour. A hash rather than an allocation counter, so an agent keeps its
 *  colour across a server restart. */
export function agentColor(agentId: string): string {
  let h = 0;
  for (let i = 0; i < agentId.length; i++) h = (h * 31 + agentId.charCodeAt(i)) >>> 0;
  return AGENT_COLORS[h % AGENT_COLORS.length]!;
}

/** The ownership halo: a ring outside the selection ring, in the owning agent's colour. */
export function drawOwnerHalo(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(x, y, 18, 0, Math.PI * 2);
  ctx.stroke();
  ctx.globalAlpha = 1;
}

/**
 * A zone: a named area tasks target. Outlined rather than filled, so the imagery under it
 * stays readable; `hot` when the pointer's order would survey it, `draft` while drawn.
 */
export function drawZone(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<{ x: number; y: number }>,
  name: string | null,
  opts: { hot?: boolean; draft?: boolean } = {},
): void {
  if (pts.length === 0) return;
  ctx.save();
  ctx.strokeStyle = opts.hot ? UNIT_COLORS.signal : "rgba(236,234,226,0.7)";
  ctx.fillStyle = opts.hot ? "rgba(232,163,61,0.10)" : "rgba(236,234,226,0.04)";
  ctx.lineWidth = opts.hot ? 1.5 : 1;
  if (opts.draft) ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(pts[0]!.x, pts[0]!.y);
  for (const p of pts.slice(1)) ctx.lineTo(p.x, p.y);
  if (!opts.draft) ctx.closePath();
  if (!opts.draft) ctx.fill();
  ctx.stroke();
  ctx.setLineDash([]);
  if (opts.draft) {
    ctx.fillStyle = UNIT_COLORS.signal;
    for (const p of pts) ctx.fillRect(p.x - 2.5, p.y - 2.5, 5, 5);
  }
  if (name) {
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    ctx.font = "500 11px ui-monospace, monospace";
    ctx.textAlign = "center";
    ctx.fillStyle = "rgba(10,10,9,0.65)";
    const w = ctx.measureText(name).width + 10;
    ctx.fillRect(cx - w / 2, cy - 9, w, 17);
    ctx.fillStyle = opts.hot ? UNIT_COLORS.signal : "rgba(236,234,226,0.9)";
    ctx.fillText(name, cx, cy + 3.5);
  }
  ctx.restore();
}

/** One survey lane in the preview: where a unit will fly, before the order is given. */
export function drawLane(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  ctx.strokeStyle = UNIT_COLORS.signal;
  ctx.globalAlpha = 0.6;
  ctx.lineWidth = 1;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}

/** A lane of a survey under way: solid once flown, dashed while still to fly. */
export function drawSurveyLane(ctx: CanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number, flown: boolean): void {
  ctx.strokeStyle = UNIT_COLORS.signal;
  ctx.globalAlpha = flown ? 0.85 : 0.4;
  ctx.lineWidth = flown ? 2.5 : 1;
  if (!flown) ctx.setLineDash([3, 5]);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}
