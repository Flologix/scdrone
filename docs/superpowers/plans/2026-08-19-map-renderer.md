# scdrone Plan 4 — Map & Renderer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The RTS core. Marquee-select drones on a satellite map, assign control groups 1–9, right-click to move, snap into formations, and see a ghost preview of exactly where every unit will land before committing — driving real aircraft.

**Architecture:** MapLibre GL renders the basemap; a single canvas overlay renders every unit. **Units never touch React.** Telemetry arrives over MQTT WebSocket into a plain mutable store, and a `requestAnimationFrame` loop draws from it directly, dead-reckoning positions between reports. React renders only chrome — the roster, the readouts, the buttons.

**Tech Stack:** Next.js 15, React 19, `maplibre-gl`, `mqtt` (browser build), TypeScript 5.7. VANTA design system (dark, Archivo/IBM Plex, radius 0, amber signal).

**Spec:** `docs/superpowers/specs/2026-08-18-scdrone-design.md` §5, §6.

---

## Why the kinematic model had to land first

Telemetry arrives at roughly 10 Hz. A canvas runs at 60. Without a velocity vector the only options are interpolating between stale positions (units visibly lag then snap) or rendering at telemetry rate (visibly choppy). With velocity, `p + v·Δt` is where the aircraft actually is between reports — smooth *and* correct. Plan 3 exists so this plan can be honest.

---

## The load-bearing rule

```
MQTT WebSocket ──► worldStore (plain mutable) ──► rAF loop ──► canvas.draw()
                        │
                        └──► React subscribes ONLY for chrome
```

The predecessor project routed every telemetry tick through React state and re-rendered a `<Marker>` component per device. That is the actual reason its map is slow, and it is why the fix is architectural rather than an optimisation. Adding a hundred units here changes the draw loop's workload and nothing else — no reconciliation, no DOM.

**If any task finds itself putting unit positions into `useState`, that is a design failure, not a shortcut.**

---

## Two decisions already made

**Basemap: Esri World Imagery raster, via MapLibre.** Same source the predecessor uses — no API key, satellite imagery, works immediately. It needs internet, which conflicts with the eventual offline-AppImage goal, so `style.ts` is written as a single seam: swapping in a local `.pmtiles` pack later touches that one file and nothing else.

**Esri's URL template is `{z}/{y}/{x}` — y before x.** Not the usual `{z}/{x}/{y}`. Getting this wrong yields a map that loads tiles successfully and shows the wrong place, which is a genuinely confusing failure.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/commands/src/telemetry.ts` | **Moved** from runtime. Pure, so the browser can use it. |
| `apps/web/src/map/style.ts` | Basemap style. The one seam for swapping tile sources. |
| `apps/web/src/map/MapView.tsx` | MapLibre instance, camera, canvas mounting. |
| `apps/web/src/world/worldStore.ts` | Mutable unit store + dead reckoning. No React. |
| `apps/web/src/world/telemetryFeed.ts` | MQTT WebSocket subscription → store. |
| `apps/web/src/map/draw.ts` | Pure drawing primitives — markers, rings, trails, ghosts. |
| `apps/web/src/map/UnitLayer.tsx` | The rAF render loop. |
| `apps/web/src/map/hitTest.ts` | Pure: screen-space marquee and click hit testing. |
| `apps/web/src/map/useSelection.ts` | Pointer handlers, marquee state, control groups. |
| `apps/web/src/map/issueCommand.ts` | Gesture → Command → POST /api/command. |
| `apps/web/src/ui/*.tsx` | VANTA chrome: roster, readout, formation bar. |
| `apps/web/app/page.tsx` | Assembly. |

---

## Task 1: Move telemetry parsing into the pure package

**Files:**
- Create: `packages/commands/src/telemetry.ts` (moved)
- Create: `packages/commands/src/telemetry.test.ts` (moved)
- Delete: `packages/runtime/src/telemetry.ts`, `packages/runtime/src/telemetry.test.ts`
- Modify: `packages/commands/src/index.ts`, `packages/runtime/src/index.ts`

`parseTelemetry` has zero imports — it is pure JSON→typed. It only lives in `runtime` by accident, and the browser cannot import it there because that package depends on `pg`.

- [ ] **Step 1: Move both files verbatim**

```bash
cd ~/Projects/scdrone
git mv packages/runtime/src/telemetry.ts packages/commands/src/telemetry.ts
git mv packages/runtime/src/telemetry.test.ts packages/commands/src/telemetry.test.ts
```

Do not change their contents. `parseTelemetry` and `TelemetrySample` move exactly as they are.

- [ ] **Step 2: Export from commands**

Add to `packages/commands/src/index.ts`, near the other exports:
```ts
export { parseTelemetry, type TelemetrySample } from "./telemetry.js";
```

- [ ] **Step 3: Re-export from runtime so nothing downstream breaks**

In `packages/runtime/src/index.ts`, replace:
```ts
export { parseTelemetry, type TelemetrySample } from "./telemetry.js";
```
with:
```ts
// Moved to @scdrone/commands: it is pure, and the browser needs it without dragging
// pg along. Re-exported here so server-side callers keep one import site.
export { parseTelemetry, type TelemetrySample } from "@scdrone/commands";
```

- [ ] **Step 4: Fix the internal import**

`packages/runtime/src/worldSnapshot.ts` and `telemetryCache.ts` import `TelemetrySample` from `./telemetry.js`. Change both to `@scdrone/commands`.

Run `cd ~/Projects/scdrone && npm run typecheck` and fix any other site the compiler reports the same way.

- [ ] **Step 5: Verify**

```bash
cd ~/Projects/scdrone && npm test && npm run typecheck
```
Expected: the same 318 tests pass — 16 telemetry tests simply counted under `commands` now instead of `runtime`. Report the split.

Confirm `commands` still has no runtime dependencies:
```bash
node -e "const d=require('./packages/commands/package.json').dependencies||{};console.log(Object.keys(d).length?'FAIL '+Object.keys(d):'PASS zero runtime dependencies')"
```

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add -A packages/commands packages/runtime
git commit -m "refactor: move telemetry parsing into @scdrone/commands

parseTelemetry is pure and the browser needs it; leaving it in the
runtime package would drag pg into the bundle. Re-exported from runtime
so server-side call sites are unchanged."
```

---

## Task 2: Web dependencies and the basemap

**Files:**
- Modify: `apps/web/package.json`
- Create: `apps/web/src/map/style.ts`
- Create: `apps/web/src/map/MapView.tsx`
- Modify: `apps/web/app/page.tsx`, `apps/web/app/layout.tsx`

- [ ] **Step 1: Add dependencies**

Add to `apps/web/package.json` `dependencies`:
```json
    "maplibre-gl": "^5.0.0",
    "mqtt": "^5.10.1",
```

Run `cd ~/Projects/scdrone && npm install`.

- [ ] **Step 2: Write the basemap style**

`apps/web/src/map/style.ts`:
```ts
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
```

- [ ] **Step 3: Write the map container**

`apps/web/src/map/MapView.tsx`:
```tsx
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
      // The unit layer owns dragging for marquee select; the map keeps pan on
      // right-drag and wheel zoom. Rotation is off: a rotating north breaks the
      // formation bearing readout for no operational gain.
      dragRotate: false,
      pitchWithRotate: false,
      touchZoomRotate: false,
      attributionControl: { compact: true },
    });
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
```

- [ ] **Step 4: Wire it into the page**

Replace `apps/web/app/page.tsx`:
```tsx
"use client";

import { useCallback, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { MapView } from "@/src/map/MapView";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [, setMap] = useState<MlMap | null>(null);
  const onReady = useCallback((m: MlMap) => setMap(m), []);
  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady} />
    </main>
  );
}
```

Replace the `<body>` style in `apps/web/app/layout.tsx` with:
```tsx
      <body style={{ margin: 0, background: "#0A0A0B", color: "#E8E6E1", overflow: "hidden" }}>
```

- [ ] **Step 5: See it**

```bash
cd ~/Projects/scdrone && npm run typecheck
(cd apps/web && npm run dev > /tmp/scdrone-web.log 2>&1 &)
sleep 15
curl -s -o /dev/null -w "HTTP %{http_code}\n" http://127.0.0.1:3210/
```
Expected: HTTP 200. Check `/tmp/scdrone-web.log` for compile errors and report any.

**Confirm the tiles actually resolve** — this is where the `{z}/{y}/{x}` ordering shows up:
```bash
curl -s -o /dev/null -w "esri tile HTTP %{http_code}\n" \
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/15/19488/29866"
```
Expected: HTTP 200. (z=15, y=19488, x=29866 is over Canberra.)

Stop the dev server when done.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web package.json package-lock.json
git commit -m "feat(web): MapLibre basemap with Esri imagery behind a single seam"
```

---

## Task 3: The world store and dead reckoning

**Files:**
- Create: `apps/web/src/world/worldStore.ts`
- Test: `apps/web/src/world/worldStore.test.ts`
- Modify: `apps/web/package.json` (add a test script), `apps/web/vitest.config.ts` (new)

This is the piece that keeps units out of React.

- [ ] **Step 1: Add a test runner to the web app**

`apps/web/vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
```

Add to `apps/web/package.json` `scripts`: `"test": "vitest run"`, and to `devDependencies`: `"vitest": "^2.1.8"`.

- [ ] **Step 2: Write the failing test**

`apps/web/src/world/worldStore.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { WorldStore } from "./worldStore";

const sample = (lat: number, lng: number, at: number, vel = { e: 0, n: 0, u: 0 }) => ({
  lat, lng, altRelM: 20, altMslM: null, speedMps: null, headingDeg: null,
  batteryPct: 90, armed: true, mode: "GUIDED", ekfOk: true,
  velocityENU: vel, receivedAt: at,
});

describe("ingest", () => {
  test("stores a unit by sysid", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.get(1)!.lat).toBe(45);
  });

  test("a newer sample replaces an older one", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    s.ingest(1, sample(46, -75, 2_000));
    expect(s.get(1)!.lat).toBe(46);
  });

  test("an out-of-order sample is discarded", () => {
    const s = new WorldStore();
    s.ingest(1, sample(46, -75, 2_000));
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.get(1)!.lat).toBe(46);
  });

  test("keeps sysids independent", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    s.ingest(2, sample(46, -75, 1_000));
    expect(s.sysids().sort()).toEqual([1, 2]);
  });
});

describe("dead reckoning", () => {
  test("at the sample instant, the rendered position is the reported one", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const p = s.renderPosition(1, 1_000)!;
    expect(p.lat).toBeCloseTo(45, 9);
    expect(p.lng).toBeCloseTo(-75, 9);
  });

  test("advances the position along the velocity vector", () => {
    // 10 m/s east for 1 s ≈ 10 m of easting.
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const p = s.renderPosition(1, 2_000)!;
    expect(p.lng).toBeGreaterThan(-75);
    // ~10 m at latitude 45 is ~1.27e-4 degrees of longitude.
    expect(p.lng - -75).toBeCloseTo(1.27e-4, 5);
    expect(p.lat).toBeCloseTo(45, 9);
  });

  test("advances north for a northward velocity", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 0, n: 10, u: 0 }));
    const p = s.renderPosition(1, 2_000)!;
    expect(p.lat).toBeGreaterThan(45);
    expect(p.lng).toBeCloseTo(-75, 9);
  });

  test("a stationary unit does not drift", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    const p = s.renderPosition(1, 5_000)!;
    expect(p.lat).toBe(45);
    expect(p.lng).toBe(-75);
  });

  test("stops extrapolating past the reckoning limit", () => {
    // Beyond the limit the aircraft may have turned, stopped, or landed. Continuing to
    // fly a phantom across the map is worse than freezing it where it was last seen.
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000, { e: 10, n: 0, u: 0 }));
    const atLimit = s.renderPosition(1, 1_000 + 2_000)!;
    const wayPast = s.renderPosition(1, 1_000 + 60_000)!;
    expect(wayPast.lng).toBeCloseTo(atLimit.lng, 9);
  });

  test("returns null for a sysid never seen", () => {
    expect(new WorldStore().renderPosition(9, 1_000)).toBeNull();
  });
});

describe("staleness", () => {
  test("reports the age of a sample", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.ageOf(1, 6_000)).toBe(5_000);
  });

  test("marks a unit stale past the threshold", () => {
    const s = new WorldStore();
    s.ingest(1, sample(45, -75, 1_000));
    expect(s.isStale(1, 5_000)).toBe(false);
    expect(s.isStale(1, 30_000)).toBe(true);
  });
});
```

- [ ] **Step 3: Run to verify it fails**

`cd ~/Projects/scdrone/apps/web && npx vitest run src/world/worldStore.test.ts`
Expected: FAIL — unresolved import.

- [ ] **Step 4: Write the store**

`apps/web/src/world/worldStore.ts`:
```ts
// Live unit state for the renderer. Deliberately NOT React state.
//
// Telemetry arrives around 10 Hz; the canvas draws at 60. Routing every sample through
// React would mean sixty reconciliations a second for data no component reads — which
// is exactly the mistake that made the predecessor's map slow. The rAF loop reads this
// store directly and React only subscribes for chrome.

import type { TelemetrySample } from "@scdrone/commands";

const EARTH_RADIUS_M = 6_371_000;
const DEG = Math.PI / 180;
const M_PER_DEG_LAT = EARTH_RADIUS_M * DEG;

/**
 * How far ahead of the last report we are willing to extrapolate.
 *
 * Beyond this the aircraft may have turned, stopped, or landed, and a marker gliding
 * confidently across the map is worse than one frozen where it was genuinely last seen.
 * Two seconds covers ~20 telemetry intervals at 10 Hz — generous for a dropped packet,
 * short enough that a real dropout is visible as a stopped unit.
 */
export const RECKON_LIMIT_MS = 2_000;

/** Telemetry older than this marks the unit stale in the UI. */
export const STALE_MS = 10_000;

export type LatLng = { lat: number; lng: number };

export class WorldStore {
  readonly #samples = new Map<number, TelemetrySample>();

  /** Store a sample. Out-of-order arrivals are discarded — UDP telemetry can reorder,
   *  and applying a stale one would move a unit backwards. */
  ingest(sysid: number, s: TelemetrySample): void {
    const prev = this.#samples.get(sysid);
    if (prev && prev.receivedAt > s.receivedAt) return;
    this.#samples.set(sysid, s);
  }

  get(sysid: number): TelemetrySample | null {
    return this.#samples.get(sysid) ?? null;
  }

  sysids(): number[] {
    return [...this.#samples.keys()];
  }

  ageOf(sysid: number, nowMs: number): number | null {
    const s = this.#samples.get(sysid);
    return s ? nowMs - s.receivedAt : null;
  }

  isStale(sysid: number, nowMs: number): boolean {
    const age = this.ageOf(sysid, nowMs);
    return age == null || age > STALE_MS;
  }

  /**
   * Where to draw this unit right now: its last reported position advanced along its
   * velocity vector. This is what turns 10 Hz telemetry into 60 fps motion that is also
   * correct — `p + v·Δt` is where the aircraft actually is between reports, not a guess
   * interpolated between two stale samples.
   */
  renderPosition(sysid: number, nowMs: number): LatLng | null {
    const s = this.#samples.get(sysid);
    if (!s) return null;
    const v = s.velocityENU;
    if (!v) return { lat: s.lat, lng: s.lng };

    const dt = Math.min(Math.max(0, nowMs - s.receivedAt), RECKON_LIMIT_MS) / 1000;
    if (dt === 0) return { lat: s.lat, lng: s.lng };

    const mPerDegLng = M_PER_DEG_LAT * Math.cos(s.lat * DEG);
    return {
      lat: s.lat + (v.n * dt) / M_PER_DEG_LAT,
      lng: s.lng + (v.e * dt) / mPerDegLng,
    };
  }

  clear(): void {
    this.#samples.clear();
  }
}
```

- [ ] **Step 5: Verify**

```bash
cd ~/Projects/scdrone/apps/web && npx vitest run src/world/worldStore.test.ts
cd ~/Projects/scdrone && npm test && npm run typecheck
```
Report the counts.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): world store with velocity-based dead reckoning"
```

---

## Task 4: Telemetry feed

**Files:**
- Create: `apps/web/src/world/telemetryFeed.ts`
- Create: `apps/web/src/world/useWorld.ts`

- [ ] **Step 1: Write the feed**

`apps/web/src/world/telemetryFeed.ts`:
```ts
"use client";

// Browser MQTT subscription. Feeds the world store directly — no React in the path.
//
// The broker's WebSocket listener is on 9002 (mapped from the container's 9001). The
// browser subscribes to the same topics the server does, so the map sees exactly what
// the planner sees, at the rate the vehicle reports.

import { parseTelemetry } from "@scdrone/commands";
import type { WorldStore } from "./worldStore";

export type FeedHandle = { stop: () => void };

const WS_URL = process.env.NEXT_PUBLIC_MQTT_WS_URL ?? "ws://127.0.0.1:9002";
const TOPIC = `${process.env.NEXT_PUBLIC_MQTT_TELEMETRY_PREFIX ?? "telemetry/drone"}/+`;

export async function startTelemetryFeed(
  store: WorldStore,
  onStatus?: (connected: boolean) => void,
): Promise<FeedHandle> {
  // Dynamic import: the mqtt browser build is sizeable and this only runs client-side.
  const mqtt = (await import("mqtt")).default;
  const client = mqtt.connect(WS_URL, {
    clientId: `scdrone-map-${Math.floor(Math.random() * 1e6)}`,
    reconnectPeriod: 2_000,
  });

  client.on("connect", () => {
    onStatus?.(true);
    client.subscribe(TOPIC, { qos: 0 });
  });
  client.on("close", () => onStatus?.(false));
  client.on("error", () => onStatus?.(false));

  client.on("message", (topic: string, payload: Uint8Array) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(new TextDecoder().decode(payload), Date.now());
    if (sample) store.ingest(sysid, sample);
  });

  return { stop: () => void client.end(true) };
}
```

- [ ] **Step 2: Write the React seam**

`apps/web/src/world/useWorld.ts`:
```ts
"use client";

// The ONLY bridge between the world store and React.
//
// It exposes the store itself (for the render loop, which reads it every frame without
// re-rendering anything) plus a low-frequency roster snapshot for chrome. The roster
// updates at 2 Hz, not 60 — a list of unit names does not need to keep pace with the
// canvas.

import { useEffect, useRef, useState } from "react";
import { startTelemetryFeed } from "./telemetryFeed";
import { WorldStore } from "./worldStore";

export type RosterEntry = {
  sysid: number;
  altRelM: number | null;
  batteryPct: number | null;
  armed: boolean;
  mode: string | null;
  stale: boolean;
};

const ROSTER_HZ = 2;

export function useWorld() {
  const storeRef = useRef<WorldStore>(null as unknown as WorldStore);
  if (!storeRef.current) storeRef.current = new WorldStore();
  const [connected, setConnected] = useState(false);
  const [roster, setRoster] = useState<RosterEntry[]>([]);

  useEffect(() => {
    let handle: { stop: () => void } | null = null;
    let cancelled = false;
    void startTelemetryFeed(storeRef.current, setConnected).then((h) => {
      if (cancelled) h.stop();
      else handle = h;
    });

    const tick = setInterval(() => {
      const now = Date.now();
      const store = storeRef.current;
      setRoster(
        store.sysids().sort((a, b) => a - b).map((sysid) => {
          const s = store.get(sysid)!;
          return {
            sysid,
            altRelM: s.altRelM,
            batteryPct: s.batteryPct,
            armed: s.armed,
            mode: s.mode,
            stale: store.isStale(sysid, now),
          };
        }),
      );
    }, 1000 / ROSTER_HZ);

    return () => {
      cancelled = true;
      handle?.stop();
      clearInterval(tick);
    };
  }, []);

  return { store: storeRef.current, roster, connected };
}
```

- [ ] **Step 3: Add the env vars**

Append to `.env.example` and `apps/web/.env.local`:
```bash
# Browser telemetry (MQTT over WebSocket)
NEXT_PUBLIC_MQTT_WS_URL=ws://127.0.0.1:9002
NEXT_PUBLIC_MQTT_TELEMETRY_PREFIX=telemetry/drone
```

- [ ] **Step 4: Verify against live SITL**

Bring up SITL + MAVProxy + bridge + web (see `scripts/dev-up.sh`; the MAVProxy relay is mandatory). Then confirm the browser path works by checking the broker's WebSocket listener directly:

```bash
cd ~/Projects/scdrone
timeout 10 node -e "
const mqtt=require('mqtt');
const c=mqtt.connect('ws://127.0.0.1:9002',{clientId:'probe'});
let n=0;
c.on('connect',()=>{console.log('WS CONNECTED');c.subscribe('telemetry/drone/+');});
c.on('message',(t,m)=>{if(n++<2)console.log('WS TELEM',t,m.toString().slice(0,120));});
c.on('error',e=>{console.error('WS ERROR',e.message);process.exit(1);});
setTimeout(()=>{console.log('messages:',n);process.exit(n>0?0:1);},8000);"
```
Expected: `WS CONNECTED` then telemetry lines. **This proves the WebSocket listener works before any browser code depends on it.** Report the output.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web .env.example
git commit -m "feat(web): MQTT WebSocket telemetry feed into the world store"
```

---

## Task 5: Drawing primitives

**Files:**
- Create: `apps/web/src/map/draw.ts`
- Test: `apps/web/src/map/draw.test.ts`

Pure functions over a 2D context. Separated from the render loop so the visual language is testable and reviewable on its own.

- [ ] **Step 1: Write the failing test**

`apps/web/src/map/draw.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { UNIT_COLORS, unitColor } from "./draw";

describe("unitColor", () => {
  test("a healthy armed unit uses the nominal colour", () => {
    expect(unitColor({ stale: false, armed: true, batteryPct: 90 })).toBe(UNIT_COLORS.nominal);
  });

  test("a disarmed unit reads as idle", () => {
    expect(unitColor({ stale: false, armed: false, batteryPct: 90 })).toBe(UNIT_COLORS.idle);
  });

  test("low battery overrides armed state", () => {
    expect(unitColor({ stale: false, armed: true, batteryPct: 15 })).toBe(UNIT_COLORS.critical);
  });

  test("stale overrides everything — an unseen unit is not 'nominal'", () => {
    expect(unitColor({ stale: true, armed: true, batteryPct: 90 })).toBe(UNIT_COLORS.lost);
    expect(unitColor({ stale: true, armed: true, batteryPct: 10 })).toBe(UNIT_COLORS.lost);
  });

  test("unknown battery is treated as critical, not nominal", () => {
    // Consistent with the rest of the system: missing data errs toward attention.
    expect(unitColor({ stale: false, armed: true, batteryPct: null })).toBe(UNIT_COLORS.critical);
  });

  test("every state maps to a defined colour", () => {
    for (const stale of [true, false])
      for (const armed of [true, false])
        for (const batteryPct of [null, 0, 15, 50, 100])
          expect(unitColor({ stale, armed, batteryPct })).toMatch(/^#[0-9A-Fa-f]{6}$/);
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then write the implementation.

`apps/web/src/map/draw.ts`:
```ts
// Drawing primitives for the unit layer. Pure functions over a 2D context.
//
// Colour is a signal here, never decoration — the VANTA rule, and a functional
// constraint: the chrome stays monochrome so these states are the only colour on
// screen and read at a glance.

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

/** A unit marker: filled chevron pointing along its heading, or a dot when unknown. */
export function drawUnit(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  headingDeg: number | null,
  color: string,
  selected: boolean,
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
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();
    return;
  }

  // Chevron, nose along the heading. Compass degrees: 0 = up (north) on screen.
  const rad = (headingDeg - 90) * (Math.PI / 180);
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(rad);
  ctx.beginPath();
  ctx.moveTo(9, 0);
  ctx.lineTo(-6, 6);
  ctx.lineTo(-3, 0);
  ctx.lineTo(-6, -6);
  ctx.closePath();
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
```

- [ ] **Step 3: Verify and commit**

```bash
cd ~/Projects/scdrone/apps/web && npx vitest run src/map/draw.test.ts
cd ~/Projects/scdrone && npm run typecheck
git add apps/web && git commit -m "feat(web): unit drawing primitives with a state colour ramp"
```

---

## Task 6: Hit testing

**Files:**
- Create: `apps/web/src/map/hitTest.ts`
- Test: `apps/web/src/map/hitTest.test.ts`

Pure screen-space geometry, separated from pointer handling so it is testable without a DOM.

- [ ] **Step 1: Write the failing test**

`apps/web/src/map/hitTest.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { inMarquee, nearestWithin, normaliseRect } from "./hitTest";

const pts = [
  { id: "a", x: 10, y: 10 },
  { id: "b", x: 50, y: 50 },
  { id: "c", x: 200, y: 200 },
];

describe("normaliseRect", () => {
  test("orders a rectangle dragged down-right", () => {
    expect(normaliseRect(10, 20, 100, 200)).toEqual({ x1: 10, y1: 20, x2: 100, y2: 200 });
  });

  test("orders a rectangle dragged up-left", () => {
    expect(normaliseRect(100, 200, 10, 20)).toEqual({ x1: 10, y1: 20, x2: 100, y2: 200 });
  });

  test("handles a zero-area drag", () => {
    expect(normaliseRect(5, 5, 5, 5)).toEqual({ x1: 5, y1: 5, x2: 5, y2: 5 });
  });
});

describe("inMarquee", () => {
  test("selects points inside the rectangle", () => {
    expect(inMarquee(pts, normaliseRect(0, 0, 100, 100))).toEqual(["a", "b"]);
  });

  test("selects nothing when the rectangle misses everything", () => {
    expect(inMarquee(pts, normaliseRect(300, 300, 400, 400))).toEqual([]);
  });

  test("includes a point exactly on the boundary", () => {
    expect(inMarquee(pts, normaliseRect(10, 10, 10, 10))).toEqual(["a"]);
  });

  test("works for a rectangle dragged in any direction", () => {
    expect(inMarquee(pts, normaliseRect(100, 100, 0, 0))).toEqual(["a", "b"]);
  });
});

describe("nearestWithin", () => {
  test("finds the closest point inside the radius", () => {
    expect(nearestWithin(pts, 12, 12, 20)).toBe("a");
  });

  test("returns null when nothing is close enough", () => {
    expect(nearestWithin(pts, 500, 500, 20)).toBeNull();
  });

  test("prefers the genuinely nearest, not the first in range", () => {
    const close = [{ id: "far", x: 18, y: 0 }, { id: "near", x: 2, y: 0 }];
    expect(nearestWithin(close, 0, 0, 20)).toBe("near");
  });

  test("uses radius inclusively", () => {
    expect(nearestWithin([{ id: "edge", x: 20, y: 0 }], 0, 0, 20)).toBe("edge");
  });

  test("returns null for an empty set", () => {
    expect(nearestWithin([], 0, 0, 20)).toBeNull();
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then implement.

`apps/web/src/map/hitTest.ts`:
```ts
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
```

- [ ] **Step 3: Verify and commit**

```bash
cd ~/Projects/scdrone/apps/web && npx vitest run src/map/hitTest.test.ts
cd ~/Projects/scdrone && npm run typecheck
git add apps/web && git commit -m "feat(web): pure screen-space hit testing"
```

---

## Task 7: The render loop

**Files:**
- Create: `apps/web/src/map/UnitLayer.tsx`
- Modify: `apps/web/app/page.tsx`

- [ ] **Step 1: Write the layer**

`apps/web/src/map/UnitLayer.tsx`:
```tsx
"use client";

// The render loop. Reads the world store directly on every animation frame and draws
// every unit to one canvas.
//
// Nothing here is React state. The canvas is a ref, the store is a ref, and the loop
// runs outside React's lifecycle entirely — React's only job is mounting this once.
// Adding a hundred units changes the cost of the for-loop below and nothing else.

import { useEffect, useRef } from "react";
import type { Map as MlMap } from "maplibre-gl";
import type { WorldStore } from "../world/worldStore";
import { drawGhost, drawMarquee, drawOrderLine, drawUnit, unitColor } from "./draw";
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
  /** Receives each frame's projected unit positions, so pointer handlers can hit-test
   *  against exactly what is on screen. */
  onProject: (points: ScreenPoint[]) => void;
};

export function UnitLayer({ map, store, selected, marquee, ghosts, onProject }: UnitLayerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Props are mirrored into refs so the loop always sees the latest values without
  // being torn down and restarted on every prop change.
  const propsRef = useRef({ selected, marquee, ghosts, onProject });
  propsRef.current = { selected, marquee, ghosts, onProject };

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
      const { selected: sel, marquee: mq, ghosts: gh, onProject: emit } = propsRef.current;
      const now = Date.now();
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);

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
        drawUnit(ctx, p.x, p.y, s.headingDeg, color, sel.has(sysid));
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
      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", cursor: "crosshair" }}
    />
  );
}
```

- [ ] **Step 2: Wire it up and see units move**

Update `apps/web/app/page.tsx` to mount the layer with an empty selection and no ghosts:
```tsx
"use client";

import { useCallback, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import { MapView } from "@/src/map/MapView";
import { UnitLayer } from "@/src/map/UnitLayer";
import { useWorld } from "@/src/world/useWorld";

const HOME: [number, number] = [149.165237, -35.363262];
const EMPTY = new Set<number>();

export default function Home() {
  const [map, setMap] = useState<MlMap | null>(null);
  const { store, roster, connected } = useWorld();
  const onReady = useCallback((m: MlMap) => setMap(m), []);

  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady}>
        {map ? (
          <UnitLayer
            map={map}
            store={store}
            selected={EMPTY}
            marquee={null}
            ghosts={[]}
            onProject={() => {}}
          />
        ) : null}
      </MapView>
      <div style={{ position: "absolute", top: 12, left: 12, fontFamily: "monospace", fontSize: 12, color: "#8A8F94" }}>
        {connected ? "MQTT connected" : "MQTT disconnected"} · {roster.length} units
      </div>
    </main>
  );
}
```

- [ ] **Step 3: VERIFY AGAINST LIVE SITL — this is the point of the task**

Bring up SITL + MAVProxy + bridge + web (`scripts/dev-up.sh`, MAVProxy relay mandatory). Then take a screenshot of the running map with a unit visible, using the browser automation tools if available, or confirm by other means and say which.

At minimum, verify the page renders and the feed connects:
```bash
curl -s http://127.0.0.1:3210/ -o /dev/null -w "page HTTP %{http_code}\n"
```
and confirm from `/tmp/scdrone-web.log` that there are no client-side compile errors.

Then command a `goto` via the API and confirm the unit's telemetry is changing — that is what the canvas is drawing:
```bash
cd ~/Projects/scdrone
UID1=$(docker compose exec -T postgres psql -U scdrone -d scdrone -t -A -c "SELECT id FROM units WHERE name='SITL-1'")
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d "{\"tool\":{\"name\":\"takeoff\",\"args\":{\"units\":[\"$UID1\"],\"alt\":25}}}"
sleep 20
timeout 6 node -e "
const mqtt=require('mqtt');const c=mqtt.connect('ws://127.0.0.1:9002');let n=0;
c.on('connect',()=>c.subscribe('telemetry/drone/+'));
c.on('message',(t,m)=>{const p=JSON.parse(m.toString());if(n++<3)console.log('WS',p.latitude,p.longitude,p.relative_alt_m,p.vel_n_m_s,p.vel_e_m_s);});
setTimeout(()=>process.exit(0),5000);"
```
**Report what you observe.** If you can take a screenshot, do — a map with a unit on it is the deliverable.

Land the vehicle and clean up all processes afterward.

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): canvas render loop with dead-reckoned unit positions"
```

---

## Task 8: Selection

**Files:**
- Create: `apps/web/src/map/useSelection.ts`
- Modify: `apps/web/app/page.tsx`

- [ ] **Step 1: Write the hook**

`apps/web/src/map/useSelection.ts`:
```tsx
"use client";

// Selection: marquee drag, click, shift-add, and control groups 1-9.
//
// The projected screen points come from the render loop, so hit testing runs against
// exactly what the operator can see — not a recomputed projection that might be a frame
// out of date.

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
  const dragRef = useRef<{ x: number; y: number; shift: boolean } | null>(null);
  const groupsRef = useRef<Map<number, number[]>>(new Map());

  const onProject = useCallback((pts: ScreenPoint[]) => {
    pointsRef.current = pts;
  }, []);

  useEffect(() => {
    if (!map) return;
    const canvas = map.getCanvasContainer().parentElement;
    if (!canvas) return;

    const rectOf = (e: PointerEvent) => {
      const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    const down = (e: PointerEvent) => {
      // Left button only. Right-drag stays with the map for panning.
      if (e.button !== 0) return;
      const { x, y } = rectOf(e);
      dragRef.current = { x, y, shift: e.shiftKey };
      setMarquee({ x1: x, y1: y, x2: x, y2: y });
    };

    const move = (e: PointerEvent) => {
      if (!dragRef.current) return;
      const { x, y } = rectOf(e);
      setMarquee({ x1: dragRef.current.x, y1: dragRef.current.y, x2: x, y2: y });
    };

    const up = (e: PointerEvent) => {
      const start = dragRef.current;
      if (!start) return;
      dragRef.current = null;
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

    canvas.addEventListener("pointerdown", down);
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
    return () => {
      canvas.removeEventListener("pointerdown", down);
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
    };
  }, [map]);

  // Control groups: Ctrl+N assigns the current selection, N recalls it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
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
```

- [ ] **Step 2: Wire it in**

Thread `selected`, `marquee`, and `onProject` from `useSelection(map)` into `UnitLayer` in `apps/web/app/page.tsx`, replacing the `EMPTY` placeholder.

Do not build the full chrome yet — **Task 11 Step 5 contains the complete final `page.tsx`** and is the single source of truth for assembly. Here, add only what this task needs so selection can be exercised.

- [ ] **Step 3: Verify and commit**

```bash
cd ~/Projects/scdrone && npm run typecheck
git add apps/web && git commit -m "feat(web): marquee select, click select, and control groups 1-9"
```

Report whether you were able to exercise selection interactively, and how.

---

## Task 9: Issuing commands

**Files:**
- Create: `apps/web/src/map/issueCommand.ts`
- Test: `apps/web/src/map/issueCommand.test.ts`
- Modify: `apps/web/app/page.tsx`

- [ ] **Step 1: Write the failing test**

`apps/web/src/map/issueCommand.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { buildGoto, buildFormUp } from "./issueCommand";

const ids = { 1: "uuid-1", 2: "uuid-2" } as Record<number, string>;

describe("buildGoto", () => {
  test("maps sysids to unit ids", () => {
    const c = buildGoto([1, 2], ids, { lat: 45, lng: -75 });
    expect(c).toEqual({ verb: "goto", units: ["uuid-1", "uuid-2"], at: { lat: 45, lng: -75 } });
  });

  test("throws when a sysid has no unit id — better than commanding the wrong drone", () => {
    expect(() => buildGoto([1, 9], ids, { lat: 45, lng: -75 })).toThrowError(/unmapped_sysid: 9/);
  });

  test("throws on an empty selection", () => {
    expect(() => buildGoto([], ids, { lat: 45, lng: -75 })).toThrowError(/no_selection/);
  });
});

describe("buildFormUp", () => {
  test("carries the shape and destination", () => {
    const c = buildFormUp([1], ids, "wedge", { lat: 45, lng: -75 });
    expect(c).toEqual({ verb: "form_up", units: ["uuid-1"], shape: "wedge", at: { lat: 45, lng: -75 } });
  });

  test("omits the destination when forming up in place", () => {
    expect(buildFormUp([1], ids, "wedge", null)).toEqual({
      verb: "form_up", units: ["uuid-1"], shape: "wedge",
    });
  });

  test("rejects an unknown shape", () => {
    expect(() => buildFormUp([1], ids, "banana", null)).toThrowError(/unknown_formation: banana/);
  });

  test("normalises a shape alias", () => {
    expect(buildFormUp([1], ids, "arrowhead", null).shape).toBe("wedge");
  });
});
```

- [ ] **Step 2: Run to verify it fails**, then implement.

`apps/web/src/map/issueCommand.ts`:
```ts
// Turning a gesture into a Command, and posting it.
//
// The map builds exactly the same `Command` values a language model produces — that
// symmetry is the whole architecture. Nothing here knows about MQTT, formations
// geometry, or safety limits; it names units and a verb, and the one server-side path
// does the rest.

import { normalizeFormationId, type Command, type LatLng } from "@scdrone/commands";

/** sysid → database unit id. The map speaks sysids; the API speaks unit ids. */
export type UnitIdMap = Record<number, string>;

function resolve(sysids: readonly number[], ids: UnitIdMap): string[] {
  if (sysids.length === 0) throw new Error("no_selection: select at least one unit");
  return sysids.map((s) => {
    const id = ids[s];
    // Commanding a drone we cannot identify is worse than refusing: a wrong id would
    // fly a different aircraft.
    if (!id) throw new Error(`unmapped_sysid: ${s} has no unit record`);
    return id;
  });
}

export function buildGoto(sysids: readonly number[], ids: UnitIdMap, at: LatLng): Command {
  return { verb: "goto", units: resolve(sysids, ids), at };
}

export function buildFormUp(
  sysids: readonly number[],
  ids: UnitIdMap,
  shape: string,
  at: LatLng | null,
): Command {
  const units = resolve(sysids, ids);
  const normalised = normalizeFormationId(shape);
  if (!normalised) throw new Error(`unknown_formation: ${shape}`);
  return at
    ? { verb: "form_up", units, shape: normalised, at }
    : { verb: "form_up", units, shape: normalised };
}

export type CommandResult = {
  ok: boolean;
  verdict: string;
  detail?: string;
};

/** POST a Command to the one server-side execution path. */
export async function postCommand(command: Command): Promise<CommandResult> {
  const r = await fetch("/api/command", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ command }),
  });
  const body = (await r.json()) as {
    verdict?: string;
    violations?: Array<{ message: string }>;
    reasons?: Array<{ message: string }>;
    error?: string;
    detail?: string;
  };
  if (!r.ok) {
    const why = body.violations?.[0]?.message ?? body.reasons?.[0]?.message ?? body.detail ?? body.error;
    return { ok: false, verdict: body.verdict ?? body.error ?? "error", detail: why };
  }
  return { ok: true, verdict: body.verdict ?? "pass" };
}
```

- [ ] **Step 3: Add the unit-id map endpoint use**

The map needs sysid → unit id. `GET /api/command` already returns units with `id` and `name`, but not `sysid`. Add `sysid` to that response.

In `apps/web/app/api/command/route.ts`, the `GET` handler maps `world.units`. `WorldState`'s `Unit` has no sysid — but `rt.units()` (the registry records) does. Change `GET` to join them:

```ts
export async function GET() {
  const rt = await getRuntime();
  const [world, units] = await Promise.all([rt.world(), rt.units()]);
  const sysidById = new Map(units.map((u) => [u.id, u.sysid]));
  return json({
    now: world.nowMs,
    units: world.units.map((u) => ({
      id: u.id, name: u.name, sysid: sysidById.get(u.id) ?? null, position: u.position,
      alt_rel_m: u.altRelM, battery_pct: u.batteryPct, armed: u.armed,
      telemetry_age_ms: u.lastTelemetryAt ? world.nowMs - u.lastTelemetryAt : null,
    })),
  });
}
```

- [ ] **Step 4: Wire right-click to move**

Add to `apps/web/app/page.tsx`: fetch the sysid→unit-id map once on mount from `GET /api/command`, and add a `contextmenu` listener on `map.getCanvasContainer()` that builds a `goto` from the selection and posts it.

**Task 11 Step 5 contains the complete final `page.tsx`** — copy the `useEffect` that registers `hover`/`commit` and the registry fetch from there rather than improvising, so the two do not drift.

- [ ] **Step 5: Verify against live SITL**

With the stack up, select a unit on the map and right-click a destination. Confirm the aircraft moves. If interactive verification is not possible, exercise the same path from the console:

```bash
cd ~/Projects/scdrone
curl -s http://127.0.0.1:3210/api/command | head -20
```
Confirm `sysid` now appears on each unit. **Report the output.**

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): right-click move — gestures build the same Commands a model does"
```

---

## Task 10: Ghost preview

**Files:**
- Create: `apps/web/src/map/useGhosts.ts`
- Modify: `apps/web/app/page.tsx`

The interaction that makes it feel like an RTS: hover a destination and see exactly where every unit will land, computed by the *same* pure `plan()` the server uses to dispatch.

- [ ] **Step 1: Write the hook**

`apps/web/src/map/useGhosts.ts`:
```tsx
"use client";

// Ghost preview: where the selection will land if the operator commits.
//
// This calls the same pure `plan()` the server calls to dispatch. Not an approximation
// of it, not a client-side reimplementation — the identical function, which is only
// possible because @scdrone/commands has no I/O and no dependencies.

import { useMemo } from "react";
import { normalizeFormationId, plan, ZERO, type Command, type Unit, type WorldState } from "@scdrone/commands";
import type { WorldStore } from "../world/worldStore";
import type { Ghost } from "./UnitLayer";

export type PendingCommand =
  | { kind: "goto"; at: { lat: number; lng: number } }
  | { kind: "form_up"; shape: string; at: { lat: number; lng: number } | null };

/**
 * Build a WorldState from the browser's store. The units carry the ids the API knows
 * about, so the resulting plan is exactly what the server would compute.
 */
function browserWorld(
  store: WorldStore,
  selected: ReadonlySet<number>,
  idBySysid: Record<number, string>,
  nowMs: number,
): { world: WorldState; unitIds: string[] } {
  const units: Unit[] = [];
  const unitIds: string[] = [];
  for (const sysid of selected) {
    const s = store.get(sysid);
    const id = idBySysid[sysid];
    if (!s || !id) continue;
    const pos = store.renderPosition(sysid, nowMs);
    if (!pos) continue;
    units.push({
      id, name: String(sysid), vehicleClass: "multicopter", tier: { tier: "waypoint" },
      position: pos, altRelM: s.altRelM ?? 0,
      velocity: s.velocityENU ?? ZERO,
      batteryPct: s.batteryPct ?? 0, armed: s.armed, lastTelemetryAt: s.receivedAt,
    });
    unitIds.push(id);
  }
  return { world: { units, nowMs }, unitIds };
}

export function useGhosts(
  store: WorldStore,
  selected: ReadonlySet<number>,
  idBySysid: Record<number, string>,
  pending: PendingCommand | null,
): Ghost[] {
  return useMemo(() => {
    if (!pending || selected.size === 0) return [];
    const now = Date.now();
    const { world, unitIds } = browserWorld(store, selected, idBySysid, now);
    if (unitIds.length === 0) return [];

    let command: Command;
    if (pending.kind === "goto") {
      command = { verb: "goto", units: unitIds, at: pending.at };
    } else {
      // Validate rather than cast: a bad shape from the UI should show no preview, not
      // be forced through the type system and fail later at dispatch.
      const shape = normalizeFormationId(pending.shape);
      if (!shape) return [];
      command = pending.at
        ? { verb: "form_up", units: unitIds, shape, at: pending.at }
        : { verb: "form_up", units: unitIds, shape };
    }

    try {
      const sysidById = new Map(Object.entries(idBySysid).map(([sys, id]) => [id, Number(sys)]));
      return plan(command, world)
        .filter((t) => t.at != null)
        .map((t) => ({ lat: t.at!.lat, lng: t.at!.lng, fromSysid: sysidById.get(t.unitId) }));
    } catch {
      // A plan that cannot be computed (a unit lost its position mid-hover) simply
      // shows no preview. The operator finds out when they commit and the envelope
      // says why.
      return [];
    }
    // Recomputed on pointer move — cheap, because plan() is pure arithmetic.
  }, [store, selected, idBySysid, pending]);
}
```

- [ ] **Step 2: Wire hover into the page**

Track `pending` state in `apps/web/app/page.tsx`: on `mousemove` over the map with a non-empty selection, set `{ kind: "goto", at: map.unproject([x, y]) }`, and clear it when the selection empties. Pass `useGhosts(...)` into `UnitLayer`.

**Task 11 Step 5 contains the complete final `page.tsx`** — take the `hover` handler from there verbatim.

- [ ] **Step 3: Verify**

```bash
cd ~/Projects/scdrone && npm run typecheck && npm test
```

With SITL up and a unit selected, moving the pointer should draw a dashed ghost square with a line from the unit. **Report whether you could confirm this visually, and how.**

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): ghost preview via the same pure plan() the server dispatches with"
```

---

## Task 11: VANTA chrome and formation control

**Files:**
- Create: `apps/web/src/ui/Roster.tsx`, `apps/web/src/ui/Readout.tsx`, `apps/web/src/ui/FormationBar.tsx`, `apps/web/src/ui/vanta.css`
- Modify: `apps/web/app/layout.tsx`, `apps/web/app/page.tsx`

Apply the VANTA design system: near-monochrome, Archivo/IBM Plex, radius 0, hairline rules, amber as the only accent. Colour on the chrome is spent nowhere, so the unit-state ramp on the canvas is the only colour on screen.

- [ ] **Step 1: Write the stylesheet**

`apps/web/src/ui/vanta.css`:
```css
/* VANTA — near-monochrome, engineering-grade. Every element carries information or
   gets cut. Colour is a signal, never decoration: the chrome spends none, so the unit
   state ramp on the canvas is the only colour on screen and reads at a glance. */
:root {
  --ink-0: #0A0A0B; --ink-1: #131417; --ink-2: #1B1D21;
  --line: #26292B; --line-strong: #3A3E43;
  --paper: #E8E6E1; --muted: #8A8F94; --dim: #5C6066;
  --signal: #E8A33D;
  --ok: #4E9B6E; --warn: #E8A33D; --crit: #C4442A;
  --mono: "IBM Plex Mono", ui-monospace, monospace;
  --sans: "IBM Plex Sans", system-ui, sans-serif;
}

.panel {
  position: absolute; background: rgba(19, 20, 23, 0.92);
  border: 1px solid var(--line); backdrop-filter: blur(4px);
  font-family: var(--sans); color: var(--paper);
}

.label {
  font-family: var(--mono); font-size: 9.5px; letter-spacing: 0.14em;
  text-transform: uppercase; color: var(--dim);
}

.row {
  display: flex; align-items: center; gap: 10px;
  padding: 6px 10px; border-bottom: 1px solid var(--line);
  font-family: var(--mono); font-size: 12px; font-variant-numeric: tabular-nums;
}
.row:last-child { border-bottom: 0; }
.row.sel { background: var(--ink-2); box-shadow: inset 2px 0 0 var(--signal); }

.dot { width: 7px; height: 7px; flex: none; }

.btn {
  appearance: none; border: 1px solid var(--line-strong); background: transparent;
  color: var(--paper); font-family: var(--mono); font-size: 10.5px;
  letter-spacing: 0.08em; text-transform: uppercase; padding: 6px 9px;
  cursor: pointer; transition: border-color 0.12s, color 0.12s;
}
.btn:hover { border-color: var(--signal); color: var(--signal); }
.btn:disabled { opacity: 0.4; cursor: default; border-color: var(--line); color: var(--dim); }

@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
```

Import it in `apps/web/app/layout.tsx` and add the Google Fonts link for Archivo + IBM Plex Sans/Mono.

- [ ] **Step 2: Write the roster**

`apps/web/src/ui/Roster.tsx`:
```tsx
"use client";

// The unit roster. Reads the 2 Hz snapshot from useWorld, never the render store — a
// list of names does not need to keep pace with the canvas.
//
// State colour comes from the same `unitColor` the canvas uses, so the panel and the
// map can never disagree about whether a unit is healthy.

import { unitColor } from "../map/draw";
import type { RosterEntry } from "../world/useWorld";

export type RosterProps = {
  roster: readonly RosterEntry[];
  selected: ReadonlySet<number>;
  onSelect: (sysid: number, additive: boolean) => void;
};

export function Roster({ roster, selected, onSelect }: RosterProps) {
  return (
    <div className="panel" style={{ top: 12, left: 12, width: 232 }}>
      <div className="label" style={{ padding: "8px 10px", borderBottom: "1px solid var(--line)" }}>
        Units · {roster.length}
      </div>
      {roster.length === 0 ? (
        <div style={{ padding: "10px", color: "var(--dim)", fontFamily: "var(--mono)", fontSize: 11 }}>
          no telemetry
        </div>
      ) : (
        roster.map((u) => (
          <button
            key={u.sysid}
            className={`row${selected.has(u.sysid) ? " sel" : ""}`}
            style={{ width: "100%", background: "none", border: 0, borderBottom: "1px solid var(--line)", textAlign: "left", cursor: "pointer", color: "inherit" }}
            onClick={(e) => onSelect(u.sysid, e.shiftKey)}
          >
            <span
              className="dot"
              style={{ background: unitColor({ stale: u.stale, armed: u.armed, batteryPct: u.batteryPct }) }}
            />
            <span style={{ width: 26 }}>{u.sysid}</span>
            <span style={{ width: 52, color: "var(--muted)" }}>
              {u.altRelM == null ? "—" : `${u.altRelM.toFixed(0)} m`}
            </span>
            <span style={{ width: 40, color: "var(--muted)" }}>
              {u.batteryPct == null ? "—" : `${u.batteryPct}%`}
            </span>
            <span style={{ color: "var(--dim)", fontSize: 10 }}>{u.stale ? "STALE" : u.mode ?? ""}</span>
          </button>
        ))
      )}
    </div>
  );
}
```

- [ ] **Step 3: Write the readout**

`apps/web/src/ui/Readout.tsx`:
```tsx
"use client";

// Status line. Deliberately terse: connection, selection size, and what the last
// command actually did — the three things an operator checks before acting again.

export type ReadoutProps = {
  connected: boolean;
  selectedCount: number;
  lastVerdict: { verdict: string; detail?: string } | null;
};

export function Readout({ connected, selectedCount, lastVerdict }: ReadoutProps) {
  const verdictColor =
    lastVerdict == null ? "var(--dim)"
    : lastVerdict.verdict === "pass" ? "var(--ok)"
    : "var(--crit)";
  return (
    <div className="panel" style={{ bottom: 12, left: 12, padding: "8px 12px", minWidth: 232 }}>
      <div className="label">Status</div>
      <div style={{ fontFamily: "var(--mono)", fontSize: 12, marginTop: 4 }}>
        <span style={{ color: connected ? "var(--ok)" : "var(--crit)" }}>
          {connected ? "MQTT LIVE" : "MQTT DOWN"}
        </span>
        <span style={{ color: "var(--dim)" }}> · </span>
        <span>{selectedCount} selected</span>
      </div>
      {lastVerdict ? (
        <div style={{ fontFamily: "var(--mono)", fontSize: 11, marginTop: 6, color: verdictColor }}>
          {lastVerdict.verdict}
          {lastVerdict.detail ? (
            <div style={{ color: "var(--muted)", marginTop: 2, maxWidth: 320 }}>{lastVerdict.detail}</div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
```

- [ ] **Step 4: Write the formation bar**

`apps/web/src/ui/FormationBar.tsx`:
```tsx
"use client";

// One button per formation. Click forms up in place; shift-click arms a pending
// form-up that lands wherever the operator clicks the map next.

import { FORMATION_IDS, FORMATION_LABELS, type FormationId } from "@scdrone/commands";

export type FormationBarProps = {
  disabled: boolean;
  onFormUp: (shape: FormationId, inPlace: boolean) => void;
};

export function FormationBar({ disabled, onFormUp }: FormationBarProps) {
  return (
    <div
      className="panel"
      style={{ bottom: 12, left: "50%", transform: "translateX(-50%)", display: "flex", gap: 1, padding: 1 }}
    >
      {FORMATION_IDS.map((id) => (
        <button
          key={id}
          className="btn"
          disabled={disabled}
          title={`${FORMATION_LABELS[id]} — click to form up in place, shift-click to place it`}
          onClick={(e) => onFormUp(id, !e.shiftKey)}
        >
          {FORMATION_LABELS[id]}
        </button>
      ))}
    </div>
  );
}
```

- [ ] **Step 5: Assemble the page**

Replace `apps/web/app/page.tsx` ENTIRELY:
```tsx
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Map as MlMap } from "maplibre-gl";
import type { FormationId } from "@scdrone/commands";
import { MapView } from "@/src/map/MapView";
import { UnitLayer } from "@/src/map/UnitLayer";
import { useSelection } from "@/src/map/useSelection";
import { useGhosts, type PendingCommand } from "@/src/map/useGhosts";
import { buildFormUp, buildGoto, postCommand, type UnitIdMap } from "@/src/map/issueCommand";
import { useWorld } from "@/src/world/useWorld";
import { Roster } from "@/src/ui/Roster";
import { Readout } from "@/src/ui/Readout";
import { FormationBar } from "@/src/ui/FormationBar";

// ArduPilot SITL's default start location (CMAC, Canberra) — matches the seeded
// geofence home, so a fresh SITL appears under the camera without configuration.
const HOME: [number, number] = [149.165237, -35.363262];

export default function Home() {
  const [map, setMap] = useState<MlMap | null>(null);
  const { store, roster, connected } = useWorld();
  const { selected, setSelected, marquee, onProject } = useSelection(map);
  const [idBySysid, setIdBySysid] = useState<UnitIdMap>({});
  const [pending, setPending] = useState<PendingCommand | null>(null);
  const [lastVerdict, setLastVerdict] = useState<{ verdict: string; detail?: string } | null>(null);

  const onReady = useCallback((m: MlMap) => setMap(m), []);

  // The map speaks sysids; the API speaks unit ids. Fetch the mapping once.
  useEffect(() => {
    void fetch("/api/command")
      .then((r) => r.json())
      .then((b: { units: Array<{ id: string; sysid: number | null }> }) => {
        const m: UnitIdMap = {};
        for (const u of b.units) if (u.sysid != null) m[u.sysid] = u.id;
        setIdBySysid(m);
      })
      .catch(() => setLastVerdict({ verdict: "error", detail: "could not load unit registry" }));
  }, []);

  const ghosts = useGhosts(store, selected, idBySysid, pending);
  const selectedSysids = useMemo(() => [...selected], [selected]);

  const send = useCallback(async (build: () => ReturnType<typeof buildGoto>) => {
    try {
      const result = await postCommand(build());
      setLastVerdict({ verdict: result.verdict, ...(result.detail ? { detail: result.detail } : {}) });
    } catch (err) {
      setLastVerdict({ verdict: "error", detail: err instanceof Error ? err.message : String(err) });
    }
  }, []);

  // Hover previews the move; right-click commits it.
  useEffect(() => {
    if (!map) return;
    const host = map.getCanvasContainer();

    const hover = (e: MouseEvent) => {
      if (selected.size === 0) { setPending(null); return; }
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      setPending({ kind: "goto", at: { lat: ll.lat, lng: ll.lng } });
    };

    const commit = (e: MouseEvent) => {
      e.preventDefault();
      if (selected.size === 0) return;
      const r = host.getBoundingClientRect();
      const ll = map.unproject([e.clientX - r.left, e.clientY - r.top]);
      void send(() => buildGoto(selectedSysids, idBySysid, { lat: ll.lat, lng: ll.lng }));
    };

    host.addEventListener("mousemove", hover);
    host.addEventListener("contextmenu", commit);
    return () => {
      host.removeEventListener("mousemove", hover);
      host.removeEventListener("contextmenu", commit);
    };
  }, [map, selected, selectedSysids, idBySysid, send]);

  const onFormUp = useCallback(
    (shape: FormationId, inPlace: boolean) => {
      if (!inPlace) return; // shift-click placement lands in a later pass
      void send(() => buildFormUp(selectedSysids, idBySysid, shape, null));
    },
    [selectedSysids, idBySysid, send],
  );

  const onRosterSelect = useCallback(
    (sysid: number, additive: boolean) => {
      setSelected((prev) => {
        if (!additive) return new Set([sysid]);
        const next = new Set(prev);
        if (next.has(sysid)) next.delete(sysid);
        else next.add(sysid);
        return next;
      });
    },
    [setSelected],
  );

  return (
    <main style={{ position: "absolute", inset: 0 }}>
      <MapView center={HOME} onReady={onReady}>
        {map ? (
          <UnitLayer
            map={map}
            store={store}
            selected={selected}
            marquee={marquee}
            ghosts={ghosts}
            onProject={onProject}
          />
        ) : null}
      </MapView>
      <Roster roster={roster} selected={selected} onSelect={onRosterSelect} />
      <Readout connected={connected} selectedCount={selected.size} lastVerdict={lastVerdict} />
      <FormationBar disabled={selected.size === 0} onFormUp={onFormUp} />
    </main>
  );
}
```

Note the panel placement: roster top-left, status bottom-left, formations bottom-centre. Nothing sits over the middle of the map — the operator needs to see the ground.

- [ ] **Step 6: Full verification**

```bash
cd ~/Projects/scdrone && npm test && npm run typecheck && npm run build
```

Then bring up the full stack and take a screenshot of the running application with at least one unit visible and selected. **That screenshot is this plan's deliverable.**

Confirm the five-stage SITL acceptance test still passes:
```bash
node scripts/sitl-smoke.mjs
```

- [ ] **Step 7: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web
git commit -m "feat(web): VANTA chrome — roster, readout, and formation control"
```

---

## Spec coverage

| Spec section | Covered by |
|---|---|
| §5.1 Units never touch React | Tasks 3, 4, 7 |
| §5.2 MapView | Task 2 |
| §5.2 UnitLayer | Tasks 5, 7 |
| §5.2 SelectionController | Tasks 6, 8 |
| §5.2 CommandController | Task 9 |
| §5.2 AgentRail | **Plan 5** — needs commander agents to exist |
| §5.2 ApprovalQueue | **Plan 5** — same |
| §5.3 Ghost preview | Task 10 |
| §5.4 Agent ownership visible | **Plan 5** |
| §6 VANTA design system | Task 11 |
| §6 Map visual language | Task 5 (state ramp), Task 11 (chrome) |

---

## Done criteria

- [ ] `npm test` passes across all workspaces; report the count
- [ ] `npm run typecheck` and `npm run build` exit 0
- [ ] `packages/commands` still has zero runtime dependencies
- [ ] Units render and move smoothly against live SITL, dead-reckoned between reports
- [ ] Marquee drag selects; click selects; shift extends; Ctrl+N assigns and N recalls a control group
- [ ] Right-click issues a `goto` that reaches the aircraft
- [ ] Hovering a destination with a selection draws ghost slots
- [ ] A formation button issues `form_up` and the aircraft rearrange
- [ ] `scripts/sitl-smoke.mjs` still passes all five stages
- [ ] A screenshot exists of the running map with a selected unit

**Next:** Plan 5 — the commander runtime. Agent delegation, event-driven wake, the approval queue, and agent-ownership rendering on the map.
