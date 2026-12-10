"use client";

// The render loop. Reads the world store directly on every animation frame and draws
// every unit to one canvas.
//
// Nothing here is React state. The canvas is a ref, the store is a ref, and the loop
// runs outside React's lifecycle entirely — React's only job is mounting this once.
// Adding a hundred units changes the cost of the for-loop below and nothing else.

import { useEffect, useRef } from "react";
import type { Map as MlMap } from "maplibre-gl";
import type { Lane, LatLng, Zone } from "@scdrone/commands";
import type { WorldStore } from "../world/worldStore";
import type { RunningSurvey } from "../world/useFleet";
import { agentColor, drawGhost, drawLane, drawMarquee, drawOrderLine, drawOwnerHalo, drawSurveyLane, drawUnit, drawZone, unitColor } from "./draw";
import type { ScreenPoint } from "./hitTest";

export type Ghost = { lat: number; lng: number; fromSysid?: number };

export type UnitLayerProps = {
  map: MlMap;
  store: WorldStore;
  selected: ReadonlySet<number>;
  /** Marquee rectangle in screen pixels while dragging, else null. */
  marquee: { x1: number; y1: number; x2: number; y2: number } | null;
  /** Preview slots to draw, computed by the caller from a pure plan(). */
  ghosts: readonly Ghost[];
  /** unit id → owning agent id, so owned units carry their agent's halo. */
  ownership: Readonly<Record<string, string>>;
  /** sysid → unit id, because the canvas speaks sysids and ownership speaks unit ids. */
  idBySysid: Readonly<Record<number, string>>;
  /** Named areas, drawn under everything else. */
  zones: readonly Zone[];
  /** The zone the pointer's order would survey, highlighted. */
  hotZoneId: string | null;
  /** Corners of a zone being drawn, or null. */
  draft: readonly LatLng[] | null;
  /** Survey lanes the pending order would fly. */
  lanes: readonly Lane[];
  /** Surveys under way: lanes flown drawn solid, lanes left dashed. */
  surveys: readonly RunningSurvey[];
  /** Receives each frame's projected unit positions, so pointer handlers can hit-test
   *  against exactly what is on screen. */
  onProject: (points: ScreenPoint[]) => void;
};

export function UnitLayer({ map, store, selected, marquee, ghosts, ownership, idBySysid, zones, hotZoneId, draft, lanes, surveys, onProject }: UnitLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Props are mirrored into refs so the loop always sees the latest values without
  // being torn down and restarted on every prop change.
  const propsRef = useRef({ selected, marquee, ghosts, ownership, idBySysid, zones, hotZoneId, draft, lanes, surveys, onProject });
  propsRef.current = { selected, marquee, ghosts, ownership, idBySysid, zones, hotZoneId, draft, lanes, surveys, onProject };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let raf = 0;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const { clientWidth: w, clientHeight: h } = canvas;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener("resize", resize);

    const frame = () => {
      const { selected: sel, marquee: mq, ghosts: gh, ownership: own, idBySysid: ids, zones: zs, hotZoneId: hot, draft: dr, lanes: ln, surveys: sv, onProject: emit } = propsRef.current;
      const now = Date.now();
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

      // Zones first: they are ground, and everything else flies over them.
      const px = (p: LatLng) => map.project([p.lng, p.lat]);
      for (const z of zs) drawZone(ctx, z.polygon.map(px), z.name, { hot: z.id === hot });
      if (dr && dr.length) drawZone(ctx, dr.map(px), null, { draft: true });
      for (const l of ln) {
        const a = px(l.a);
        const b = px(l.b);
        drawLane(ctx, a.x, a.y, b.x, b.y);
      }
      for (const s of sv) {
        s.lanes.forEach((l, i) => {
          if (s.skipped.includes(i)) return;
          const a = px(l.a);
          const b = px(l.b);
          drawSurveyLane(ctx, a.x, a.y, b.x, b.y, s.done[i] === true);
        });
      }

      const points: ScreenPoint[] = [];

      // Order lines first, so markers sit on top of them.
      for (const g of gh) {
        if (g.fromSysid == null) continue;
        const from = store.renderPosition(g.fromSysid, now);
        if (!from) continue;
        const a = map.project([from.lng, from.lat]);
        const b = map.project([g.lng, g.lat]);
        drawOrderLine(ctx, a.x, a.y, b.x, b.y);
      }

      for (const g of gh) {
        const p = map.project([g.lng, g.lat]);
        drawGhost(ctx, p.x, p.y);
      }

      for (const sysid of store.sysids()) {
        const pos = store.renderPosition(sysid, now);
        if (!pos) continue;
        const s = store.get(sysid)!;
        const p = map.project([pos.lng, pos.lat]);
        points.push({ id: String(sysid), x: p.x, y: p.y });
        const color = unitColor({
          stale: store.isStale(sysid, now),
          armed: s.armed,
          batteryPct: s.batteryPct,
        });
        // Ownership sits outside the selection ring: who commands it, and whether the
        // operator has it selected, are separate facts.
        const ownerId = own[ids[sysid] ?? ""] ?? null;
        if (ownerId) drawOwnerHalo(ctx, p.x, p.y, agentColor(ownerId));
        drawUnit(ctx, p.x, p.y, s.headingDeg, color, sel.has(sysid), s.vehicleClass ?? "multicopter");
      }

      if (mq) drawMarquee(ctx, mq.x1, mq.y1, mq.x2, mq.y2);

      emit(points);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", resize);
    };
  }, [map, store]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: "absolute",
        inset: 0,
        width: "100%",
        height: "100%",
        // The canvas sits ON TOP of the map, so it must be transparent to the pointer.
        // Without this it swallows every event: MapLibre would lose wheel-zoom and pan,
        // and the selection handlers — which attach to the map's own canvas container —
        // would never fire at all. The layer draws; it does not listen.
        pointerEvents: "none",
      }}
    />
  );
}
