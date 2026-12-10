"use client";

// Drawing a zone: Z, click the corners, Enter to close it, then name it.
//
// While drawing, a left click places a corner instead of selecting. The listener is on
// the capture phase of the same element useSelection listens on, and stops the event
// there — so selection needs no "unless drawing" branch, and cannot half-handle a click.
//
//   Z           start drawing            Enter       close the shape (3+ corners)
//   left-click  place a corner           Backspace   remove the last corner
//   Esc         abandon it (through the game menu's escape-first hook, in page.tsx)

import { useCallback, useEffect, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import type { LatLng } from "@scdrone/commands";

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
};

export function useZoneDraw(map: MlMap | null) {
  /** Corners placed so far, or null when not drawing. */
  const [draft, setDraft] = useState<LatLng[] | null>(null);
  /** A closed shape waiting for its name. */
  const [naming, setNaming] = useState<LatLng[] | null>(null);

  const start = useCallback(() => { setNaming(null); setDraft([]); }, []);

  /** Abandon whatever is in progress. True if there was something to abandon. */
  const cancel = useCallback((): boolean => {
    if (draft == null && naming == null) return false;
    setDraft(null);
    setNaming(null);
    return true;
  }, [draft, naming]);

  const close = useCallback(() => {
    if (!draft || draft.length < 3) return;
    setNaming(draft);
    setDraft(null);
  }, [draft]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (typing(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      if (draft == null && naming == null && (e.key === "z" || e.key === "Z")) { e.preventDefault(); start(); return; }
      if (draft == null) return;
      if (e.key === "Enter") { e.preventDefault(); close(); }
      else if (e.key === "Backspace") { e.preventDefault(); setDraft((d) => (d ? d.slice(0, -1) : d)); }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [draft, naming, start, close]);

  useEffect(() => {
    if (!map || draft == null) return;
    const host = map.getCanvasContainer();
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      setDraft((d) => [...(d ?? []), { lat: ll.lat, lng: ll.lng }]);
    };
    host.addEventListener("pointerdown", down, { capture: true });
    host.style.cursor = "crosshair";
    return () => {
      host.removeEventListener("pointerdown", down, { capture: true });
      host.style.cursor = "";
    };
  }, [map, draft]);

  return { draft, naming, start, cancel, close, done: () => setNaming(null) };
}
