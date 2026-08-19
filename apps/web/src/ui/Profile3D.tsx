"use client";

// The vertical dimension, in a box.
//
// Reads the world store directly on every frame, exactly as the map's unit layer does —
// positions never become React state. The panel is a viewer, not a controller: you fly on
// the map and glance here to see the shape of the formation, which is the one thing a
// top-down view cannot show. A `stack` is a single dot on the map and a column here.
//
// Drag to orbit. Wheel to zoom.

import { useEffect, useRef, useState } from "react";
import { frameAt, toENU, type Vec3 } from "@scdrone/commands";
import { agentColor, unitColor } from "../map/draw";
import { defaultCamera, project3d, type Camera } from "../map/project3d";
import type { WorldStore } from "../world/worldStore";

export type Profile3DProps = {
  store: WorldStore;
  selected: ReadonlySet<number>;
  ownership: Readonly<Record<string, string>>;
  idBySysid: Readonly<Record<number, string>>;
};

const W = 300;
const H = 220;
/** Ring spacing on the ground, in metres. Gives the eye a sense of scale. */
const GRID_RINGS = [25, 50, 100, 200];

export function Profile3D({ store, selected, ownership, idBySysid }: Profile3DProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const camRef = useRef<Camera>(defaultCamera());
  const dragRef = useRef<{ x: number; y: number } | null>(null);
  const propsRef = useRef({ selected, ownership, idBySysid });
  propsRef.current = { selected, ownership, idBySysid };
  const [hint, setHint] = useState("");

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    let raf = 0;
    const frame = () => {
      const { selected: sel, ownership: own, idBySysid: ids } = propsRef.current;
      const cam = camRef.current;
      const now = Date.now();
      const view = { width: W, height: H };

      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = "#0A0A0B";
      ctx.fillRect(0, 0, W, H);

      const sysids = store.sysids();
      const fixes = sysids
        .map((sysid) => ({ sysid, pos: store.renderPosition(sysid, now), s: store.get(sysid) }))
        .filter((f): f is { sysid: number; pos: { lat: number; lng: number }; s: NonNullable<ReturnType<WorldStore["get"]>> } =>
          f.pos != null && f.s != null);

      if (fixes.length === 0) {
        ctx.fillStyle = "#5C6066";
        ctx.font = '11px "IBM Plex Mono", monospace';
        ctx.fillText("no telemetry", 12, H / 2);
        raf = requestAnimationFrame(frame);
        return;
      }

      // Anchor at the fleet's own centroid, on the ground, so the view stays put as the
      // group moves and altitude is measured from where they are rather than from home.
      const origin = {
        lat: fixes.reduce((a, f) => a + f.pos.lat, 0) / fixes.length,
        lng: fixes.reduce((a, f) => a + f.pos.lng, 0) / fixes.length,
        altM: 0,
      };
      const frameRef = frameAt(origin);

      const pts = fixes.map((f) => {
        const enu: Vec3 = toENU(frameRef, { lat: f.pos.lat, lng: f.pos.lng, altM: f.s.altRelM ?? 0 });
        return { ...f, enu };
      });

      // Fit the box to the fleet, with a floor so a tight formation is not magnified into
      // meaningless jitter.
      const spread = Math.max(
        60,
        ...pts.map((p) => Math.max(Math.abs(p.enu.e), Math.abs(p.enu.n), p.enu.u * 1.4)),
      );
      cam.scaleM = spread * 3.2;

      // ── ground rings ────────────────────────────────────────────────
      ctx.strokeStyle = "#26292B";
      ctx.lineWidth = 1;
      for (const r of GRID_RINGS) {
        if (r > cam.scaleM) continue;
        ctx.beginPath();
        let started = false;
        for (let a = 0; a <= 360; a += 12) {
          const t = a * (Math.PI / 180);
          const q = project3d({ e: Math.cos(t) * r, n: Math.sin(t) * r, u: 0 }, cam, view);
          if (!q) { started = false; continue; }
          if (!started) { ctx.moveTo(q.x, q.y); started = true; } else ctx.lineTo(q.x, q.y);
        }
        ctx.stroke();
      }

      // North tick, so the orbit never leaves you disoriented.
      const c0 = project3d({ e: 0, n: 0, u: 0 }, cam, view);
      const cN = project3d({ e: 0, n: GRID_RINGS[GRID_RINGS.length - 1]!, u: 0 }, cam, view);
      if (c0 && cN) {
        ctx.strokeStyle = "#3A3E43";
        ctx.beginPath();
        ctx.moveTo(c0.x, c0.y);
        ctx.lineTo(cN.x, cN.y);
        ctx.stroke();
        ctx.fillStyle = "#5C6066";
        ctx.font = '9px "IBM Plex Mono", monospace';
        ctx.fillText("N", cN.x - 3, cN.y - 4);
      }

      // ── units, far to near so nearer ones draw on top ───────────────
      const drawn = pts
        .map((p) => ({ p, scr: project3d(p.enu, cam, view), base: project3d({ ...p.enu, u: 0 }, cam, view) }))
        .filter((d) => d.scr && d.base)
        .sort((a, b) => b.scr!.depth - a.scr!.depth);

      for (const { p, scr, base } of drawn) {
        const stale = store.isStale(p.sysid, now);
        const color = unitColor({ stale, armed: p.s.armed, batteryPct: p.s.batteryPct });

        // The drop-line is what makes altitude legible: without it a high unit and a
        // distant one look identical.
        ctx.strokeStyle = "#3A3E43";
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(base!.x, base!.y);
        ctx.lineTo(scr!.x, scr!.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // Ground shadow, so the footprint reads even when the marker is high.
        ctx.fillStyle = "#26292B";
        ctx.beginPath();
        ctx.ellipse(base!.x, base!.y, 3.5, 1.6, 0, 0, Math.PI * 2);
        ctx.fill();

        const ownerId = own[ids[p.sysid] ?? ""] ?? null;
        if (ownerId) {
          ctx.strokeStyle = agentColor(ownerId);
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(scr!.x, scr!.y, 7, 0, Math.PI * 2);
          ctx.stroke();
        }
        if (sel.has(p.sysid)) {
          ctx.strokeStyle = "#E8A33D";
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.arc(scr!.x, scr!.y, 10, 0, Math.PI * 2);
          ctx.stroke();
        }

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(scr!.x, scr!.y, 4, 0, Math.PI * 2);
        ctx.fill();

        ctx.fillStyle = "#8A8F94";
        ctx.font = '9px "IBM Plex Mono", monospace';
        ctx.fillText(`${p.sysid}·${(p.s.altRelM ?? 0).toFixed(0)}m`, scr!.x + 8, scr!.y + 3);
      }

      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [store]);

  return (
    <div className="panel" style={{ position: "static", width: W + 2 }}>
      <div
        className="label"
        style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)", display: "flex", justifyContent: "space-between" }}
      >
        <span>Elevation</span>
        <span style={{ color: "var(--dim)" }}>{hint || "drag to orbit"}</span>
      </div>
      <canvas
        ref={canvasRef}
        width={W}
        height={H}
        style={{ display: "block", width: W, height: H, cursor: "grab", touchAction: "none" }}
        onPointerDown={(e) => {
          dragRef.current = { x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
          setHint("orbiting");
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          const cam = camRef.current;
          cam.yawDeg = (cam.yawDeg + (e.clientX - d.x) * 0.4) % 360;
          // Clamped short of straight down: overhead reproduces the map and shows no height.
          cam.pitchDeg = Math.max(4, Math.min(78, cam.pitchDeg + (e.clientY - d.y) * 0.3));
          dragRef.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerUp={(e) => {
          dragRef.current = null;
          e.currentTarget.releasePointerCapture?.(e.pointerId);
          setHint("");
        }}
        onWheel={(e) => {
          const cam = camRef.current;
          cam.distanceM = Math.max(60, Math.min(1200, cam.distanceM * (e.deltaY > 0 ? 1.12 : 0.89)));
        }}
      />
    </div>
  );
}
