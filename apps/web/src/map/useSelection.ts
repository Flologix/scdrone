"use client";

// Selection: marquee drag, click, shift-add, and control groups 1-9.
//
// The projected screen points come from the render loop, so hit testing runs against
// exactly what the operator can see — not a recomputed projection that might be a frame
// out of date.
//
// Gesture map. The RTS thesis makes left-drag the marquee and right-click the move
// order, which leaves MapLibre no pan gesture: its DragPan handler is bound to the LEFT
// button, and DragRotate — the right-button handler — is disabled because a rotating
// north breaks the bearing readout. So dragPan is turned off here and pan is rebound to
// the middle button. Wheel zoom and arrow-key pan are MapLibre's own defaults and are
// left alone.
//
//   left-drag    marquee select        right-click   move (goto)
//   left-click   select unit           middle-drag   pan
//   shift+left   extend selection      wheel         zoom
//   1-9          recall control group  arrows        pan
//   ctrl+1-9     assign control group

import { useCallback, useEffect, useRef, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { inMarquee, nearestWithin, normaliseRect, type ScreenPoint } from "./hitTest";

/** How close a click has to be to count as hitting a unit. */
const CLICK_RADIUS_PX = 18;
/** Below this drag distance, a pointer-up is a click rather than a marquee. */
const DRAG_THRESHOLD_PX = 4;

export type Marquee = { x1: number; y1: number; x2: number; y2: number };

export function useSelection(map: MlMap | null) {
  const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
  const [marquee, setMarquee] = useState<Marquee | null>(null);
  const pointsRef = useRef<ScreenPoint[]>([]);
  const dragRef = useRef<{ x: number; y: number; shift: boolean; pointerId: number } | null>(null);
  const panRef = useRef<{ x: number; y: number; pointerId: number } | null>(null);
  const groupsRef = useRef<Map<number, number[]>>(new Map());

  const onProject = useCallback((pts: ScreenPoint[]) => {
    pointsRef.current = pts;
  }, []);

  useEffect(() => {
    if (!map) return;
    const host = map.getCanvasContainer();

    // The marquee owns left-drag, so the map cannot also pan with it.
    map.dragPan.disable();

    const rectOf = (e: PointerEvent) => {
      const r = host.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const down = (e: PointerEvent) => {
      if (e.button === 1) {
        // Middle button pans. preventDefault stops the browser's autoscroll widget.
        e.preventDefault();
        panRef.current = { x: e.clientX, y: e.clientY, pointerId: e.pointerId };
        host.setPointerCapture(e.pointerId);
        return;
      }
      if (e.button !== 0) return;
      const { x, y } = rectOf(e);
      dragRef.current = { x, y, shift: e.shiftKey, pointerId: e.pointerId };
      // Capture, so a drag that leaves the map still finishes on this element rather
      // than stranding the marquee on screen forever.
      host.setPointerCapture(e.pointerId);
      setMarquee({ x1: x, y1: y, x2: x, y2: y });
    };

    const move = (e: PointerEvent) => {
      const pan = panRef.current;
      if (pan) {
        map.panBy([pan.x - e.clientX, pan.y - e.clientY], { duration: 0 });
        pan.x = e.clientX;
        pan.y = e.clientY;
        return;
      }
      if (!dragRef.current) return;
      const { x, y } = rectOf(e);
      setMarquee({ x1: dragRef.current.x, y1: dragRef.current.y, x2: x, y2: y });
    };

    const up = (e: PointerEvent) => {
      if (panRef.current?.pointerId === e.pointerId) {
        panRef.current = null;
        host.releasePointerCapture?.(e.pointerId);
        return;
      }
      const start = dragRef.current;
      if (!start) return;
      dragRef.current = null;
      host.releasePointerCapture?.(e.pointerId);
      setMarquee(null);
      const { x, y } = rectOf(e);
      const dragged = Math.hypot(x - start.x, y - start.y);

      const hits =
        dragged < DRAG_THRESHOLD_PX
          ? (() => {
              const id = nearestWithin(pointsRef.current, x, y, CLICK_RADIUS_PX);
              return id ? [id] : [];
            })()
          : inMarquee(pointsRef.current, normaliseRect(start.x, start.y, x, y));

      const ids = hits.map(Number);
      setSelected((prev) => {
        if (!start.shift) return new Set(ids);
        // Shift extends rather than replaces — the RTS convention.
        const next = new Set(prev);
        for (const id of ids) next.add(id);
        return next;
      });
    };

    // Middle-click otherwise opens autoscroll on Linux/Windows and pastes on X11.
    const noAuxPaste = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };

    host.addEventListener("pointerdown", down);
    host.addEventListener("pointermove", move);
    host.addEventListener("pointerup", up);
    host.addEventListener("pointercancel", up);
    host.addEventListener("auxclick", noAuxPaste);
    return () => {
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointercancel", up);
      host.removeEventListener("auxclick", noAuxPaste);
      map.dragPan.enable();
    };
  }, [map]);

  // Control groups: Ctrl+N assigns the current selection, N recalls it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Typing a number into a field (a port, a sysid) is not recalling a group.
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const n = Number(e.key);
      if (!Number.isInteger(n) || n < 1 || n > 9) return;
      if (e.ctrlKey || e.metaKey) {
        groupsRef.current.set(n, [...selected]);
        e.preventDefault();
      } else {
        const g = groupsRef.current.get(n);
        if (g) setSelected(new Set(g));
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [selected]);

  return { selected, setSelected, marquee, onProject, groups: groupsRef.current };
}
