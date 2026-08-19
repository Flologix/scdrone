# scdrone Plan 3 — Kinematic Model Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the 2D-plus-scalar-altitude model with a proper kinematic one — units carry position *and* velocity as vectors in a local East-North-Up frame, formations become 3D offsets, and deconfliction predicts conflicts before they happen.

**Architecture:** All geometry moves into a local ENU tangent frame anchored per-operation at the relevant centroid. The sphere is touched exactly twice — entering and leaving the frame — and everything between is linear algebra. Velocity is an *input* to planning, not an output: ArduPilot's GOTO path commands position only, so `UnitTarget` and the dispatch wire format are unchanged.

**Tech Stack:** TypeScript 5.7 (ESM, strict), npm workspaces, Vitest. No new dependencies — `packages/commands` stays dependency-free.

**Spec:** amends `docs/superpowers/specs/2026-08-18-scdrone-design.md` §3.4, §4.4. Task 1 records the amendment.

---

## Why this lands before the map

The renderer consumes unit positions every frame. Telemetry arrives at roughly 10 Hz; a canvas runs at 60. Without a velocity vector the only options are to interpolate between stale positions (units visibly lag and snap) or to render at telemetry rate (visibly choppy). With velocity, dead reckoning gives smooth motion that is also *correct* — `p + v·dt` is where the aircraft actually is between reports. Building the canvas against the old model would mean writing it twice.

---

## The one behaviour change that proves the model

Everything else here is machinery. The observable outcome is a new **`stack`** formation: units holding at the same ground position, separated vertically. That is the minimal thing that cannot be expressed today, it is operationally real (layered overwatch, holding patterns), and it forces the vertical component through the entire chain — offsets → frame → `plan()` → per-unit `altRelM` → envelope altitude check → dispatch. If `stack` flies in SITL, the model works.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/commands/src/vec3.ts` | Vector arithmetic. Pure, no domain knowledge. |
| `packages/commands/src/frame.ts` | ENU tangent frame; `toENU` / `fromENU`. The only place the sphere meets the vectors. |
| `packages/commands/src/formationOffsets.ts` | Formations as `Vec3` offsets in a body frame (forward/right/up). |
| `packages/commands/src/formationGeometry.ts` | **Kept** as a 2D wrapper over the offsets — its 19 existing tests become the regression net. |
| `packages/commands/src/cpa.ts` | Closest-point-of-approach between two moving units. |
| `packages/commands/src/deconflict.ts` | Reworked: true 3D separation plus predicted-conflict warnings. |
| `packages/commands/src/world.ts` | `Unit` gains `velocity`. |
| `packages/commands/src/plan.ts` | Computes in-frame; `form_up` emits per-unit altitude. |
| `packages/runtime/src/telemetry.ts` | Parses the velocity vector. |
| `packages/bridge/src/bridge.js` | Publishes the velocity vector (telemetry path only). |

---

## Task 1: Vector arithmetic

**Files:**
- Create: `packages/commands/src/vec3.ts`
- Test: `packages/commands/src/vec3.test.ts`
- Modify: `docs/superpowers/specs/2026-08-18-scdrone-design.md`

- [ ] **Step 1: Record the spec amendment**

In the spec, find §3.4 and append this paragraph immediately after the `plan()` / `dispatch()` code block:

```markdown
**Kinematic model (Plan 3 amendment).** Units carry position *and* velocity as `Vec3`
values in a local East-North-Up tangent frame anchored per-operation at the relevant
centroid. Formations are `Vec3` offsets in a body frame, so altitude is a real dimension
rather than a side-channel scalar. Velocity is an input to planning, not an output —
ArduPilot's GOTO path commands position only, so `UnitTarget` stays positional and the
dispatch wire format is unchanged.
```

- [ ] **Step 2: Write the failing test**

`packages/commands/src/vec3.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { add, cross, dot, norm, scale, sub, vec3, ZERO, type Vec3 } from "./vec3.js";

const v = (e: number, n: number, u: number): Vec3 => vec3(e, n, u);

describe("construction", () => {
  test("vec3 builds a point", () => {
    expect(v(1, 2, 3)).toEqual({ e: 1, n: 2, u: 3 });
  });

  test("ZERO is the origin", () => {
    expect(ZERO).toEqual({ e: 0, n: 0, u: 0 });
  });
});

describe("arithmetic", () => {
  test("add is componentwise", () => {
    expect(add(v(1, 2, 3), v(10, 20, 30))).toEqual({ e: 11, n: 22, u: 33 });
  });

  test("sub is componentwise", () => {
    expect(sub(v(10, 20, 30), v(1, 2, 3))).toEqual({ e: 9, n: 18, u: 27 });
  });

  test("scale multiplies every component", () => {
    expect(scale(v(1, -2, 3), 2)).toEqual({ e: 2, n: -4, u: 6 });
  });

  test("add and sub are inverses", () => {
    const a = v(3, -7, 11);
    const b = v(-2, 5, 0.5);
    expect(sub(add(a, b), b)).toEqual(a);
  });

  test("scaling by zero gives the origin", () => {
    expect(scale(v(9, 9, 9), 0)).toEqual(ZERO);
  });
});

describe("dot", () => {
  test("of orthogonal axes is zero", () => {
    expect(dot(v(1, 0, 0), v(0, 1, 0))).toBe(0);
    expect(dot(v(0, 1, 0), v(0, 0, 1))).toBe(0);
  });

  test("of a vector with itself is its squared length", () => {
    expect(dot(v(3, 4, 0), v(3, 4, 0))).toBe(25);
  });

  test("is negative for opposing vectors", () => {
    expect(dot(v(1, 0, 0), v(-1, 0, 0))).toBe(-1);
  });
});

describe("norm", () => {
  test("of a 3-4-5 triangle", () => {
    expect(norm(v(3, 4, 0))).toBe(5);
  });

  test("includes the vertical component", () => {
    // 3-4-12 → 13
    expect(norm(v(3, 4, 12))).toBe(13);
  });

  test("of the origin is zero", () => {
    expect(norm(ZERO)).toBe(0);
  });

  test("is unaffected by direction", () => {
    expect(norm(v(-3, -4, 0))).toBe(5);
  });
});

describe("cross", () => {
  test("east × north is up — the frame is right-handed", () => {
    expect(cross(v(1, 0, 0), v(0, 1, 0))).toEqual({ e: 0, n: 0, u: 1 });
  });

  test("of parallel vectors is the origin", () => {
    expect(cross(v(2, 4, 6), v(1, 2, 3))).toEqual(ZERO);
  });

  test("anticommutes", () => {
    const a = v(1, 2, 3);
    const b = v(4, 5, 6);
    expect(cross(a, b)).toEqual(scale(cross(b, a), -1));
  });
});

describe("purity", () => {
  test("operations never mutate their inputs", () => {
    const a = v(1, 2, 3);
    const b = v(4, 5, 6);
    add(a, b); sub(a, b); scale(a, 5); cross(a, b);
    expect(a).toEqual({ e: 1, n: 2, u: 3 });
    expect(b).toEqual({ e: 4, n: 5, u: 6 });
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/vec3.test.ts`
Expected: FAIL — `Failed to resolve import "./vec3.js"`.

- [ ] **Step 4: Write the implementation**

`packages/commands/src/vec3.ts`:
```ts
// Vector arithmetic in a local East-North-Up frame. Metres.
//
// Deliberately named by axis (`e`, `n`, `u`) rather than `x`, `y`, `z`: this package
// spends its life converting between frames, and a component called `y` invites the
// reader to guess whether it means north or up. It never does here.
//
// Right-handed: east × north = up.

export type Vec3 = { e: number; n: number; u: number };

export const ZERO: Vec3 = { e: 0, n: 0, u: 0 };

export const vec3 = (e: number, n: number, u: number): Vec3 => ({ e, n, u });

export const add = (a: Vec3, b: Vec3): Vec3 => ({ e: a.e + b.e, n: a.n + b.n, u: a.u + b.u });

export const sub = (a: Vec3, b: Vec3): Vec3 => ({ e: a.e - b.e, n: a.n - b.n, u: a.u - b.u });

export const scale = (a: Vec3, k: number): Vec3 => ({ e: a.e * k, n: a.n * k, u: a.u * k });

export const dot = (a: Vec3, b: Vec3): number => a.e * b.e + a.n * b.n + a.u * b.u;

export const norm = (a: Vec3): number => Math.hypot(a.e, a.n, a.u);

export const cross = (a: Vec3, b: Vec3): Vec3 => ({
  e: a.n * b.u - a.u * b.n,
  n: a.u * b.e - a.e * b.u,
  u: a.e * b.n - a.n * b.e,
});
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/vec3.test.ts`
Expected: PASS — 18 tests.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/vec3.ts packages/commands/src/vec3.test.ts docs/superpowers/specs/2026-08-18-scdrone-design.md
git commit -m "feat(commands): Vec3 arithmetic in an East-North-Up frame"
```

---

## Task 2: ENU tangent frame

**Files:**
- Create: `packages/commands/src/frame.ts`
- Test: `packages/commands/src/frame.test.ts`

This is the only module where the sphere meets the vectors. Everything downstream is linear.

- [ ] **Step 1: Write the failing test**

`packages/commands/src/frame.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { distanceMeters } from "./geodesy.js";
import { frameAt, fromENU, toENU } from "./frame.js";
import { norm, sub, vec3 } from "./vec3.js";

const ORIGIN = { lat: -35.363262, lng: 149.165237, altM: 584 };
const f = frameAt(ORIGIN);

describe("frameAt", () => {
  test("carries its origin", () => {
    expect(f.origin).toEqual(ORIGIN);
  });

  test("defaults altitude to zero when omitted", () => {
    expect(frameAt({ lat: 45, lng: -75 }).origin.altM).toBe(0);
  });
});

describe("toENU", () => {
  test("the origin maps to the zero vector", () => {
    const p = toENU(f, ORIGIN);
    expect(norm(p)).toBeCloseTo(0, 9);
  });

  test("north of the origin is positive n, zero e", () => {
    const p = toENU(f, { lat: ORIGIN.lat + 0.001, lng: ORIGIN.lng, altM: ORIGIN.altM });
    expect(p.n).toBeGreaterThan(0);
    expect(p.e).toBeCloseTo(0, 6);
    expect(p.u).toBeCloseTo(0, 6);
  });

  test("east of the origin is positive e, zero n", () => {
    const p = toENU(f, { lat: ORIGIN.lat, lng: ORIGIN.lng + 0.001, altM: ORIGIN.altM });
    expect(p.e).toBeGreaterThan(0);
    expect(p.n).toBeCloseTo(0, 6);
  });

  test("above the origin is positive u", () => {
    const p = toENU(f, { ...ORIGIN, altM: ORIGIN.altM + 25 });
    expect(p.u).toBe(25);
  });

  test("treats a missing altitude as the frame's own", () => {
    expect(toENU(f, { lat: ORIGIN.lat, lng: ORIGIN.lng }).u).toBe(0);
  });
});

describe("fromENU", () => {
  test("the zero vector maps back to the origin", () => {
    const g = fromENU(f, vec3(0, 0, 0));
    expect(g.lat).toBeCloseTo(ORIGIN.lat, 9);
    expect(g.lng).toBeCloseTo(ORIGIN.lng, 9);
    expect(g.altM).toBe(ORIGIN.altM);
  });

  test("round-trips a geodetic point to sub-millimetre", () => {
    const pt = { lat: ORIGIN.lat + 0.004, lng: ORIGIN.lng - 0.006, altM: 600 };
    const back = fromENU(f, toENU(f, pt));
    expect(distanceMeters(pt.lat, pt.lng, back.lat, back.lng)).toBeLessThan(0.001);
    expect(back.altM).toBeCloseTo(pt.altM, 9);
  });

  test("round-trips a vector exactly", () => {
    const v = vec3(123.4, -567.8, 90.1);
    const back = toENU(f, fromENU(f, v));
    expect(norm(sub(back, v))).toBeLessThan(0.001);
  });
});

describe("tangent-plane accuracy", () => {
  test("agrees with spherical distance to better than 0.5 m at 5 km", () => {
    // The frame is a linearisation — that is the point, it is what makes the vectors
    // composable. This pins how much accuracy that costs at operational range.
    const far = { lat: ORIGIN.lat + 0.045, lng: ORIGIN.lng, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, far.lat, far.lng);
    const planar = norm(toENU(f, far));
    expect(Math.abs(planar - spherical)).toBeLessThan(0.5);
    expect(spherical).toBeGreaterThan(4_500);
  });

  test("agrees to better than 0.05 m at formation scale (100 m)", () => {
    const near = { lat: ORIGIN.lat + 0.0009, lng: ORIGIN.lng, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, near.lat, near.lng);
    const planar = norm(toENU(f, near));
    expect(Math.abs(planar - spherical)).toBeLessThan(0.05);
  });

  test("east-west distance accounts for latitude convergence", () => {
    // A degree of longitude is shorter away from the equator. If the cos(lat) factor
    // were missing this would be out by ~18% at 35 degrees.
    const east = { lat: ORIGIN.lat, lng: ORIGIN.lng + 0.01, altM: ORIGIN.altM };
    const spherical = distanceMeters(ORIGIN.lat, ORIGIN.lng, east.lat, east.lng);
    expect(Math.abs(norm(toENU(f, east)) - spherical)).toBeLessThan(0.5);
  });
});

describe("bodyToENU", () => {
  test("with yaw 0, forward is north and right is east", async () => {
    const { bodyToENU } = await import("./frame.js");
    const p = bodyToENU(0, vec3(10, 5, 2)); // body: right=e, forward=n, up=u
    expect(p.n).toBeCloseTo(5, 9);
    expect(p.e).toBeCloseTo(10, 9);
    expect(p.u).toBe(2);
  });

  test("with yaw 90, forward points east", async () => {
    const { bodyToENU } = await import("./frame.js");
    const p = bodyToENU(90, vec3(0, 10, 0));
    expect(p.e).toBeCloseTo(10, 6);
    expect(p.n).toBeCloseTo(0, 6);
  });

  test("rotation preserves length", async () => {
    const { bodyToENU } = await import("./frame.js");
    const v = vec3(3, 4, 12);
    for (const yaw of [0, 37, 90, 180, 271, 359]) {
      expect(norm(bodyToENU(yaw, v))).toBeCloseTo(13, 9);
    }
  });

  test("leaves the vertical component untouched", async () => {
    const { bodyToENU } = await import("./frame.js");
    expect(bodyToENU(137, vec3(1, 2, 42)).u).toBe(42);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/frame.test.ts`
Expected: FAIL — `Failed to resolve import "./frame.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/frame.ts`:
```ts
// A local East-North-Up tangent frame anchored at a geodetic point.
//
// This is the only module where the sphere meets the vectors. Positions enter as
// lat/lng/alt, become metres in a flat local frame, and leave the same way. Everything
// between is linear algebra — which is the entire reason the frame exists: rotations
// compose, offsets add, and separations are vector norms.
//
// The linearisation costs accuracy that grows with distance from the origin. Anchoring
// a frame per-operation at the relevant centroid keeps that distance small: at
// formation scale the error is under 5 cm, and it is still under 0.5 m at 5 km. Both
// are pinned by tests.

import type { LatLng, Meters } from "./types.js";
import { vec3, type Vec3 } from "./vec3.js";

const EARTH_RADIUS_M = 6_371_000;
const DEG = Math.PI / 180;

/** A geodetic point with an altitude. `altM` is metres above home, matching telemetry. */
export type Geo = LatLng & { altM?: Meters };

export type Frame = {
  origin: LatLng & { altM: Meters };
  /** Metres per degree of longitude at this latitude. Precomputed — every conversion needs it. */
  readonly mPerDegLng: number;
  readonly mPerDegLat: number;
};

export function frameAt(origin: Geo): Frame {
  const altM = origin.altM ?? 0;
  const mPerDegLat = EARTH_RADIUS_M * DEG;
  return {
    origin: { lat: origin.lat, lng: origin.lng, altM },
    mPerDegLat,
    mPerDegLng: mPerDegLat * Math.cos(origin.lat * DEG),
  };
}

/** Geodetic point → metres in the frame. */
export function toENU(frame: Frame, p: Geo): Vec3 {
  return vec3(
    (p.lng - frame.origin.lng) * frame.mPerDegLng,
    (p.lat - frame.origin.lat) * frame.mPerDegLat,
    (p.altM ?? frame.origin.altM) - frame.origin.altM,
  );
}

/** Metres in the frame → geodetic point. */
export function fromENU(frame: Frame, v: Vec3): LatLng & { altM: Meters } {
  return {
    lat: frame.origin.lat + v.n / frame.mPerDegLat,
    lng: frame.origin.lng + v.e / frame.mPerDegLng,
    altM: frame.origin.altM + v.u,
  };
}

/**
 * Rotate a body-frame offset into the ENU frame.
 *
 * Body axes: `e` = right (cross-track), `n` = forward (along-track), `u` = up. Yaw is a
 * compass bearing — 0 = north, 90 = east — so forward points along the heading.
 *
 * Only yaw is applied. Formations stay level, which is what multicopters actually do;
 * banking a formation as a rigid body is a fixed-wing concern and not modelled here.
 */
export function bodyToENU(yawDeg: number, body: Vec3): Vec3 {
  const rad = yawDeg * DEG;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  // Forward (body n) maps to (sin, cos) in ENU; right (body e) maps to (cos, -sin).
  return vec3(
    body.n * sin + body.e * cos,
    body.n * cos - body.e * sin,
    body.u,
  );
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/frame.test.ts`
Expected: PASS — 19 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/frame.ts packages/commands/src/frame.test.ts
git commit -m "feat(commands): ENU tangent frame with pinned linearisation error"
```

---

## Task 3: Formations as 3D offsets

**Files:**
- Create: `packages/commands/src/formationOffsets.ts`
- Test: `packages/commands/src/formationOffsets.test.ts`
- Modify: `packages/commands/src/formations.ts` (add `stack`)
- Modify: `packages/commands/src/formationGeometry.ts` (becomes a wrapper)

**The 19 existing `formationGeometry.test.ts` tests must keep passing unchanged.** They are the regression net proving the refactor did not alter 2D behaviour.

- [ ] **Step 1: Add `stack` to the catalogue**

In `packages/commands/src/formations.ts`, add `"stack"` to the END of `FORMATION_IDS`:
```ts
export const FORMATION_IDS = [
  "column",
  "sweep",
  "v",
  "wedge",
  "scattered",
  "square",
  "echelon_left",
  "echelon_right",
  "stack",
] as const;
```
and add its label to `FORMATION_LABELS`:
```ts
  stack: "Stack",
```
and these aliases to `FORMATION_ALIASES`:
```ts
  stacked: "stack",
  tower: "stack",
  "vertical stack": "stack",
```

Run `cd ~/Projects/scdrone/packages/commands && npx tsc --noEmit`.
Expected: FAIL with `TS2366` on `getFormationPositions` — the exhaustive switch has no `stack` case. That is the compile-time guarantee from Plan 1 doing its job. Report the error, then continue.

- [ ] **Step 2: Write the failing test**

`packages/commands/src/formationOffsets.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { FORMATION_IDS } from "./formations.js";
import { formationOffsets } from "./formationOffsets.js";
import { norm } from "./vec3.js";

describe("contract shared by every formation", () => {
  test("returns exactly `count` offsets", () => {
    for (const id of FORMATION_IDS) {
      for (const count of [1, 2, 3, 5, 9]) {
        expect(formationOffsets(id, count, 20, 7)).toHaveLength(count);
      }
    }
  });

  test("returns nothing for count <= 0", () => {
    for (const id of FORMATION_IDS) {
      expect(formationOffsets(id, 0, 20, 7)).toEqual([]);
      expect(formationOffsets(id, -3, 20, 7)).toEqual([]);
    }
  });

  test("produces finite components", () => {
    for (const id of FORMATION_IDS) {
      for (const o of formationOffsets(id, 6, 25, 7)) {
        expect(Number.isFinite(o.e)).toBe(true);
        expect(Number.isFinite(o.n)).toBe(true);
        expect(Number.isFinite(o.u)).toBe(true);
      }
    }
  });

  test("scales with spacing", () => {
    for (const id of FORMATION_IDS) {
      if (id === "scattered") continue; // seeded jitter, asserted separately
      const tight = Math.max(...formationOffsets(id, 6, 10, 7).map(norm));
      const wide = Math.max(...formationOffsets(id, 6, 20, 7).map(norm));
      if (tight < 0.001) continue;
      expect(wide / tight).toBeCloseTo(2, 1);
    }
  });
});

describe("the eight level formations stay level", () => {
  test("every offset has zero vertical component", () => {
    for (const id of FORMATION_IDS) {
      if (id === "stack") continue;
      for (const o of formationOffsets(id, 6, 20, 7)) expect(o.u).toBe(0);
    }
  });
});

describe("body-frame axes", () => {
  test("column trails backwards along the forward axis", () => {
    const o = formationOffsets("column", 3, 20, 0);
    expect(o[0]).toEqual({ e: 0, n: 0, u: 0 });
    expect(o[1]!.n).toBeCloseTo(-20, 9);
    expect(o[2]!.n).toBeCloseTo(-40, 9);
    expect(o[1]!.e).toBe(0);
  });

  test("sweep spreads along the right axis, centred", () => {
    const o = formationOffsets("sweep", 3, 20, 0);
    expect(o[0]!.e).toBeCloseTo(-20, 9);
    expect(o[1]!.e).toBeCloseTo(0, 9);
    expect(o[2]!.e).toBeCloseTo(20, 9);
    expect(o.every((x) => x.n === 0)).toBe(true);
  });

  test("echelon_left steps back and to the left", () => {
    const o = formationOffsets("echelon_left", 2, 20, 0);
    expect(o[1]!.n).toBeLessThan(0);
    expect(o[1]!.e).toBeLessThan(0);
  });
});

describe("stack — the formation that needs the third dimension", () => {
  test("separates purely vertically", () => {
    const o = formationOffsets("stack", 4, 15, 0);
    for (const x of o) {
      expect(x.e).toBe(0);
      expect(x.n).toBe(0);
    }
  });

  test("places the first unit at the base and climbs by spacing", () => {
    const o = formationOffsets("stack", 4, 15, 0);
    expect(o.map((x) => x.u)).toEqual([0, 15, 30, 45]);
  });

  test("a single unit sits at the origin", () => {
    expect(formationOffsets("stack", 1, 15, 0)).toEqual([{ e: 0, n: 0, u: 0 }]);
  });
});

describe("scattered", () => {
  test("is deterministic for a given seed", () => {
    expect(formationOffsets("scattered", 5, 20, 42)).toEqual(
      formationOffsets("scattered", 5, 20, 42),
    );
  });

  test("differs between seeds", () => {
    expect(formationOffsets("scattered", 5, 20, 42)).not.toEqual(
      formationOffsets("scattered", 5, 20, 43),
    );
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formationOffsets.test.ts`
Expected: FAIL — `Failed to resolve import "./formationOffsets.js"`.

- [ ] **Step 4: Write the offsets module**

`packages/commands/src/formationOffsets.ts`:
```ts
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
```

The `switch` has no `default` on purpose — adding a formation without geometry stays a compile error.

- [ ] **Step 5: Rewrite `formationGeometry.ts` as a wrapper**

Replace the body of `getFormationPositions` so it delegates, keeping its exact signature and behaviour:

```ts
export function getFormationPositions(
  centerLat: number,
  centerLng: number,
  formation: FormationId,
  count: number,
  bearingDeg = 0,
  spacingM: number = DEFAULT_SPACING_M,
  scatterSeed = 0,
): Array<[number, number]> {
  // 2D view of the 3D model: project the offsets into the frame and drop altitude.
  // Retained because a lot of surface only wants ground positions, and because its
  // tests are the regression net for the vector refactor.
  const frame = frameAt({ lat: centerLat, lng: centerLng });
  return formationOffsets(formation, count, spacingM, scatterSeed)
    .map((body) => fromENU(frame, bodyToENU(bearingDeg, body)))
    .map((g) => [g.lat, g.lng] as [number, number]);
}
```

Add the imports it needs (`frameAt`, `fromENU`, `bodyToENU`, `formationOffsets`) and delete the now-unused local `place` helper and the old `switch`. Keep `DEFAULT_SPACING_M`, `VehicleClass`, `VEHICLE_MIN_SPACING_M`, and `clampSpacingForVehicle` exactly as they are.

- [ ] **Step 6: Verify the regression net**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formationGeometry.test.ts src/formationOffsets.test.ts src/formations.test.ts`

Expected: **all 19 existing `formationGeometry` tests still pass unchanged**, plus the new offsets tests, plus formations tests.

If any `formationGeometry` test now fails, the refactor changed 2D behaviour — STOP and report which one and by how much. Do not edit that test file.

**Also expect one failure OUTSIDE that file**, in `plan.test.ts`'s fixed-wing spacing
test. Its tolerance was `toBeCloseTo(50, 6)` — 0.5 µm — which pins the test to a specific
projection rather than to its intent. The old path placed slots with two sequential
great-circle legs; the new one uses a linear tangent plane. Both are valid local
approximations and they agree exactly on cardinal bearings, but differ by ~70 µm on a
diagonal. Relax that assertion to `toBeCloseTo(VEHICLE_MIN_SPACING_M.fixed_wing, 2)` —
1 cm — which still detects the 30 m difference it exists to catch, 3000x over, and update
its comment to explain why a tighter bound would be testing the projection.

Then run `npx tsc --noEmit` — expected clean (the `stack` case now exists).

- [ ] **Step 7: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/formationOffsets.ts packages/commands/src/formationOffsets.test.ts packages/commands/src/formations.ts packages/commands/src/formationGeometry.ts
git commit -m "feat(commands): formations as 3D body-frame offsets, plus a stack formation"
```

---

## Task 4: Closest point of approach

**Files:**
- Create: `packages/commands/src/cpa.ts`
- Test: `packages/commands/src/cpa.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/commands/src/cpa.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { closestApproach } from "./cpa.js";
import { vec3 } from "./vec3.js";

const still = vec3(0, 0, 0);

describe("stationary pairs", () => {
  test("two stationary units never close — CPA is now, at current range", () => {
    const r = closestApproach({ p: vec3(0, 0, 0), v: still }, { p: vec3(100, 0, 0), v: still });
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBeCloseTo(100, 9);
  });

  test("co-located stationary units are at zero range now", () => {
    const r = closestApproach({ p: vec3(0, 0, 0), v: still }, { p: vec3(0, 0, 0), v: still });
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBe(0);
  });
});

describe("closing pairs", () => {
  test("head-on closure predicts the meeting time and zero miss distance", () => {
    // 100 m apart, closing at 10 m/s combined → meet at t = 10 s.
    const a = { p: vec3(0, 0, 0), v: vec3(5, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-5, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });

  test("crossing tracks that intersect predict a collision", () => {
    // A runs east from the origin; B runs north from 100 m east, 100 m south. Both
    // reach (100, 0, 0) at t = 10 — the tracks genuinely intersect, so the miss
    // distance is zero. This is a different failure mode from a head-on: neither unit
    // ever sees the other closing along its own track.
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(100, -100, 0), v: vec3(0, 10, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });

  test("crossing tracks that miss predict the real miss distance", () => {
    // The same geometry with B's start shifted 20 m east, so the tracks no longer
    // intersect. Closest approach is 14.14 m at t = 11 — close enough to matter, far
    // enough that present separation (156 m) tells you nothing about it.
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(120, -100, 0), v: vec3(0, 10, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(11, 6);
    expect(r.distanceM).toBeCloseTo(14.142, 3);
  });

  test("the predicted miss is never larger than the current separation when closing", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(200, 10, 0), v: vec3(-10, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.distanceM).toBeLessThan(200);
  });
});

describe("diverging pairs", () => {
  test("units already separating have their CPA now, not in the past", () => {
    // They passed each other before t=0; the closest approach is behind them.
    const a = { p: vec3(0, 0, 0), v: vec3(-10, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(10, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBe(0);
    expect(r.distanceM).toBeCloseTo(100, 9);
  });
});

describe("vertical separation", () => {
  test("units on the same ground track but different altitudes never collide", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(10, 0, 0) };
    const b = { p: vec3(100, 0, 50), v: vec3(-10, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(5, 6);
    expect(r.distanceM).toBeCloseTo(50, 6);
  });

  test("a climbing unit can conflict with a level one", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(0, 0, 5) };
    const b = { p: vec3(0, 0, 50), v: vec3(0, 0, 0) };
    const r = closestApproach(a, b);
    expect(r.tSeconds).toBeCloseTo(10, 6);
    expect(r.distanceM).toBeCloseTo(0, 6);
  });
});

describe("horizon", () => {
  test("a conflict beyond the horizon is reported at the horizon, not beyond it", () => {
    // Closing very slowly: unclamped CPA would be ~1000 s away.
    const a = { p: vec3(0, 0, 0), v: vec3(0.05, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-0.05, 0, 0) };
    const r = closestApproach(a, b, 60);
    expect(r.tSeconds).toBe(60);
    expect(r.distanceM).toBeCloseTo(94, 0);
  });

  test("a conflict inside the horizon is unaffected by it", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(5, 0, 0) };
    const b = { p: vec3(100, 0, 0), v: vec3(-5, 0, 0) };
    expect(closestApproach(a, b, 60).tSeconds).toBeCloseTo(10, 6);
  });
});

describe("symmetry", () => {
  test("the result does not depend on argument order", () => {
    const a = { p: vec3(0, 0, 0), v: vec3(7, -3, 1) };
    const b = { p: vec3(80, 40, 10), v: vec3(-2, 6, -1) };
    const ab = closestApproach(a, b);
    const ba = closestApproach(b, a);
    expect(ba.tSeconds).toBeCloseTo(ab.tSeconds, 9);
    expect(ba.distanceM).toBeCloseTo(ab.distanceM, 9);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/cpa.test.ts`
Expected: FAIL — `Failed to resolve import "./cpa.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/cpa.ts`:
```ts
// Closest point of approach between two units in motion.
//
// This is what makes deconfliction predictive rather than reactive. Present separation
// says nothing useful on its own: two aircraft 200 m apart closing at 30 m/s are in more
// trouble than two 20 m apart flying parallel. CPA answers "how close will they get, and
// when" — which is precisely the reasoning a unit with only its own view cannot do.
//
// Straight-line extrapolation. Real aircraft turn, so treat the result as a warning
// signal rather than ground truth; it is deliberately not wired to block orders.

import { add, dot, norm, scale, sub, type Vec3 } from "./vec3.js";

export type Kinematic = { p: Vec3; v: Vec3 };

export type Approach = {
  /** Seconds from now until closest approach. 0 when the pair is already separating. */
  tSeconds: number;
  /** Separation in metres at that moment. */
  distanceM: number;
};

/** How far ahead to look. Beyond this, a slow convergence is not actionable. */
export const DEFAULT_HORIZON_S = 120;

export function closestApproach(
  a: Kinematic,
  b: Kinematic,
  horizonSeconds: number = DEFAULT_HORIZON_S,
): Approach {
  const dp = sub(b.p, a.p);
  const dv = sub(b.v, a.v);
  const vv = dot(dv, dv);

  // Zero relative velocity: the pair holds its separation, so "closest" is now.
  // Also catches the common case of two stationary units.
  let t = vv < 1e-12 ? 0 : -dot(dp, dv) / vv;

  // A negative time means they were closest in the past and are now separating; the
  // nearest future approach is the present. Clamp forward to the horizon so a pair
  // converging imperceptibly slowly does not report a conflict twenty minutes out.
  if (t < 0) t = 0;
  else if (t > horizonSeconds) t = horizonSeconds;

  return { tSeconds: t, distanceM: norm(add(dp, scale(dv, t))) };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/cpa.test.ts`
Expected: PASS — 12 tests. (Report the actual count; earlier tasks were each off by one.)

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/cpa.ts packages/commands/src/cpa.test.ts
git commit -m "feat(commands): closest-point-of-approach prediction"
```

---

## Task 5: Units carry velocity

**Files:**
- Modify: `packages/commands/src/world.ts`
- Modify: `packages/commands/src/world.test.ts`
- Modify: `packages/runtime/src/telemetry.ts`
- Modify: `packages/runtime/src/telemetry.test.ts`
- Modify: `packages/runtime/src/worldSnapshot.ts`
- Modify: `packages/runtime/src/worldSnapshot.test.ts`

**Note on frames:** MAVLink `GLOBAL_POSITION_INT` reports velocity in **NED** — north, east, **down** — in cm/s. The bridge will publish it in that frame (Task 6), matching the protocol. The conversion to ENU happens here, at the parse boundary, which is where frame conversions belong.

- [ ] **Step 1: Extend `Unit` in `packages/commands/src/world.ts`**

Add the import:
```ts
import { ZERO, type Vec3 } from "./vec3.js";
```

Add to the `Unit` type, after `altRelM`:
```ts
  /**
   * Velocity in metres per second, East-North-Up. Zero when the vehicle has not
   * reported it — which reads as "stationary", the conservative assumption for
   * conflict prediction since it never invents closure that is not there.
   */
  velocity: Vec3;
```

Add a test to `packages/commands/src/world.test.ts` inside the existing `describe("unitsById", ...)` block:
```ts
  test("carries velocity through lookup", () => {
    const u = { ...mkUnit("a", 45, -75), velocity: { e: 3, n: 4, u: 0 } };
    const w = world([u]);
    expect(unitsById(w, ["a"])[0]!.velocity).toEqual({ e: 3, n: 4, u: 0 });
  });
```
and add `velocity: ZERO,` to the `mkUnit` helper in that file, importing `ZERO` from `./vec3.js`.

- [ ] **Step 2: Extend telemetry parsing**

Add to `TelemetrySample` in `packages/runtime/src/telemetry.ts`, after `speedMps`:
```ts
  /** Velocity in m/s, East-North-Up. Null when the vehicle has not reported it. */
  velocityENU: { e: number; n: number; u: number } | null;
```

Inside `parseTelemetry`, before the return, add:
```ts
  // MAVLink GLOBAL_POSITION_INT reports NED — north, east, DOWN. The bridge publishes
  // it in that frame to stay faithful to the protocol; converting to ENU is this
  // boundary's job. Note `u = -down`.
  const vn = pick(o, "vel_n_m_s");
  const ve = pick(o, "vel_e_m_s");
  const vd = pick(o, "vel_d_m_s");
  // `+ 0` collapses signed zero. Negating a reported `vel_d_m_s: 0` yields `-0`, which
  // is not Object.is-equal to `0` and so fails strict comparisons while being invisible
  // in output — the same trap `vec3()` guards against in @scdrone/commands. This path
  // builds the object directly and so has to guard it here too.
  const velocityENU =
    vn != null && ve != null ? { e: ve + 0, n: vn + 0, u: (vd != null ? -vd : 0) + 0 } : null;
```
and add `velocityENU,` to the returned object.

Add these tests to `packages/runtime/src/telemetry.test.ts`:
```ts
describe("velocity", () => {
  test("converts NED to ENU, flipping down into up", () => {
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 3, vel_e_m_s: 4, vel_d_m_s: -2 }),
      1,
    )!;
    // down = -2 means climbing at 2 m/s
    expect(s.velocityENU).toEqual({ e: 4, n: 3, u: 2 });
  });

  test("treats a missing vertical component as level flight", () => {
    const s = parseTelemetry(
      JSON.stringify({ latitude: 45, longitude: -75, vel_n_m_s: 3, vel_e_m_s: 4 }),
      1,
    )!;
    expect(s.velocityENU).toEqual({ e: 4, n: 3, u: 0 });
  });

  test("is null when the vehicle reports no horizontal velocity", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75 }), 1)!;
    expect(s.velocityENU).toBeNull();
  });
});
```

- [ ] **Step 3: Carry it into the world snapshot**

In `packages/runtime/src/worldSnapshot.ts`, add to the mapped unit, after `altRelM`:
```ts
      // Unreported velocity reads as stationary. That is conservative for conflict
      // prediction: it never invents closure that is not there.
      velocity: s?.velocityENU ?? { e: 0, n: 0, u: 0 },
```

Add to `packages/runtime/src/worldSnapshot.test.ts`:
```ts
  test("carries reported velocity into the world", () => {
    const cache = new TelemetryCache();
    cache.put(1, { ...sample(45, 900), velocityENU: { e: 4, n: 3, u: 1 } });
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.units[0]!.velocity).toEqual({ e: 4, n: 3, u: 1 });
  });

  test("defaults velocity to zero when unreported", () => {
    const cache = new TelemetryCache();
    cache.put(1, { ...sample(45, 900), velocityENU: null });
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.units[0]!.velocity).toEqual({ e: 0, n: 0, u: 0 });
  });
```
and add `velocityENU: null,` to the `sample` helper in that file.

- [ ] **Step 4: Fix every other construction site**

Adding a required field to `Unit` and `TelemetrySample` breaks every test helper that builds one. Run:
```bash
cd ~/Projects/scdrone && npm run typecheck
```
and add `velocity: ZERO` (importing `ZERO` from `./vec3.js`) or `velocityENU: null` to each reported site. Expected sites: `plan.test.ts`, `envelope.test.ts`, `index.test.ts` in `commands`; `telemetryCache.test.ts`, `dispatch.test.ts` if it builds units.

Do NOT change any assertion — only add the new field to fixtures.

- [ ] **Step 5: Verify**

Run: `cd ~/Projects/scdrone && npm test && npm run typecheck`
Expected: everything passes; typecheck clean. Report the counts.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src packages/runtime/src
git commit -m "feat(commands,runtime): units carry an ENU velocity vector"
```

---

## Task 6: Bridge publishes the velocity vector

**Files:**
- Modify: `packages/bridge/src/bridge.js` — **telemetry publish path ONLY**

**The constraint from Plan 2 still holds:** the command sequences in this file are empirically tuned and must not be touched. This change is confined to the telemetry payload — additive JSON fields that cannot affect ARM/MODE/TAKEOFF timing at all.

The bridge already parses the vector and discards it:
```js
const vx = data.vx != null ? data.vx / 100 : 0;   // north m/s
const vy = data.vy != null ? data.vy / 100 : 0;   // east  m/s
const lastSpeed = Math.hypot(vx, vy);             // ← vector collapsed to a scalar
```

- [ ] **Step 1: Capture the vector**

In the `GlobalPositionInt` branch, immediately after the existing `const vy = ...` line, add:
```js
    /** scdrone: keep the velocity vector, not just its magnitude. MAVLink reports
     *  NED in cm/s; publish it in that frame and let the consumer convert. */
    const vz = data.vz != null ? data.vz / 100 : 0;
    v.lastVelNed = { n: vx, e: vy, d: vz };
```

- [ ] **Step 2: Publish it**

In the telemetry payload block, after the `payload.speed_m_s = ...` line, add:
```js
    if (v.lastVelNed) {
      payload.vel_n_m_s = Number(v.lastVelNed.n.toFixed(2));
      payload.vel_e_m_s = Number(v.lastVelNed.e.toFixed(2));
      payload.vel_d_m_s = Number(v.lastVelNed.d.toFixed(2));
    }
```

- [ ] **Step 3: Prove the change is confined**

```bash
cd ~/Projects/scdrone
diff <(sed 's/[[:space:]]*$//' ~/Projects/FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js) \
     <(sed 's/[[:space:]]*$//' packages/bridge/src/bridge.js)
```
Expected: the three Plan 2 edits (header, `MQTT_URL`, `dbWriteTelemetry`) **plus exactly these two additions**. Nothing in any command handler.

**Report the complete diff.** If a command handler appears, revert and redo.

- [ ] **Step 4: Prove it against live SITL**

Bring up SITL with the MAVProxy relay (see `scripts/dev-up.sh`; the relay is mandatory — the bridge never requests telemetry streams):
```bash
# SITL on 14551 — use run_in_background
~/Projects/ardupilot/build/sitl/bin/arducopter --model quad --speedup 1 \
  --defaults ~/Projects/ardupilot/Tools/autotest/default_params/copter.parm \
  --sysid 1 --uartA udpclient:127.0.0.1:14551
```
```bash
# MAVProxy relay — use run_in_background
mavproxy.py --master=udpin:0.0.0.0:14551 --out=udp:127.0.0.1:14550 --daemon --non-interactive
```
```bash
cd ~/Projects/scdrone
MQTT_URL=mqtt://127.0.0.1:1884 MAVLINK_UDP_PORT=14550 node packages/bridge/src/bridge.js > /tmp/scdrone-bridge.log 2>&1 &
sleep 8
timeout 15 node -e "
const mqtt=require('mqtt');const c=mqtt.connect('mqtt://127.0.0.1:1884');let n=0;
c.on('connect',()=>c.subscribe('telemetry/drone/+'));
c.on('message',(t,m)=>{const p=JSON.parse(m.toString());
  if(n++<2)console.log('TELEM',JSON.stringify({vel_n_m_s:p.vel_n_m_s,vel_e_m_s:p.vel_e_m_s,vel_d_m_s:p.vel_d_m_s,speed_m_s:p.speed_m_s}));});
setTimeout(()=>{console.log('messages:',n);process.exit(n>0?0:1);},13000);"
```
Expected: the three `vel_*_m_s` fields present. On the ground they will be near zero — that is correct and still proves the fields flow.

Then clean up: `pkill -f arducopter; pkill -f mavproxy.py; pkill -f "packages/bridge/src/bridge.js"`

**Report the telemetry output.**

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/bridge/src/bridge.js
git commit -m "feat(bridge): publish the NED velocity vector, not just its magnitude"
```

---

## Task 7: Predictive deconfliction

**Files:**
- Modify: `packages/commands/src/deconflict.ts`
- Modify: `packages/commands/src/deconflict.test.ts`

The current implementation fakes 3D with a horizontal distance plus a 15 m altitude band. Replace that with a true vector norm, and add predicted conflicts.

- [ ] **Step 1: Rewrite the test file**

Replace `packages/commands/src/deconflict.test.ts` ENTIRELY:
```ts
import { describe, expect, test } from "vitest";
import { deconflict, type Claim } from "./deconflict.js";
import { vec3, ZERO } from "./vec3.js";

const claim = (
  unitId: string,
  owner: Claim["owner"],
  p: { e: number; n: number; u: number },
  v = ZERO,
): Claim => ({ unitId, owner, at: p, velocity: v });

const pilot = { kind: "pilot" } as const;
const agent = (id: string) => ({ kind: "agent", agentId: id }) as const;

describe("ownership arbitration", () => {
  test("reports nothing when no unit is claimed twice", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", agent("g1"), vec3(500, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "contested_unit")).toEqual([]);
  });

  test("flags a unit claimed by two agents", () => {
    const c = [claim("a", agent("g1"), vec3(0, 0, 0)), claim("a", agent("g2"), vec3(100, 0, 0))];
    const contested = deconflict(c, 5).find((x) => x.kind === "contested_unit");
    expect(contested).toBeDefined();
    expect(contested!.message).toMatch(/a.*g1.*g2/);
  });

  test("does not flag a pilot overriding an agent — the pilot always wins", () => {
    const c = [claim("a", agent("g1"), vec3(0, 0, 0)), claim("a", pilot, vec3(100, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "contested_unit")).toEqual([]);
  });
});

describe("separation — now genuinely 3D", () => {
  test("flags two units routed into the same point", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(0, 0, 0))];
    const s = deconflict(c, 5).find((x) => x.kind === "separation");
    expect(s).toBeDefined();
    expect(s!.message).toMatch(/a.*b/);
  });

  test("vertical separation counts toward the distance, not as a special case", () => {
    // 4 m apart horizontally, 3 m vertically → 5 m, exactly at the floor.
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(4, 0, 3))];
    expect(deconflict(c, 5).filter((x) => x.kind === "separation")).toEqual([]);
    expect(deconflict(c, 6).filter((x) => x.kind === "separation")).toHaveLength(1);
  });

  test("purely vertical separation is sufficient on its own", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(0, 0, 20))];
    expect(deconflict(c, 5).filter((x) => x.kind === "separation")).toEqual([]);
  });

  test("never compares a unit against itself", () => {
    expect(deconflict([claim("a", pilot, vec3(0, 0, 0))], 5)).toEqual([]);
  });
});

describe("predicted conflicts", () => {
  test("warns about two units on a collision course, even though they are far apart now", () => {
    // 400 m apart, closing at 20 m/s → meet in 20 s. Present separation looks fine.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", agent("g1"), vec3(400, 0, 0), vec3(-10, 0, 0)),
    ];
    const conflicts = deconflict(c, 5);
    expect(conflicts.filter((x) => x.kind === "separation")).toEqual([]);
    const pred = conflicts.find((x) => x.kind === "predicted");
    expect(pred).toBeDefined();
    if (pred?.kind === "predicted") {
      expect(pred.inSeconds).toBeCloseTo(20, 0);
      expect(pred.distanceM).toBeCloseTo(0, 1);
      expect(pred.message).toMatch(/20 s/);
    }
  });

  test("does not warn about units flying parallel", () => {
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", pilot, vec3(0, 50, 0), vec3(10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("does not warn about units already separating", () => {
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(-10, 0, 0)),
      claim("b", pilot, vec3(100, 0, 0), vec3(10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("does not warn when the closure resolves above the separation floor", () => {
    // Converging, but the closest they ever get is 60 m.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(10, 0, 0)),
      claim("b", pilot, vec3(400, 60, 0), vec3(-10, 0, 0)),
    ];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("a present separation breach is reported once, not also as predicted", () => {
    // Already too close AND closing — one finding, not two.
    const c = [
      claim("a", pilot, vec3(0, 0, 0), vec3(1, 0, 0)),
      claim("b", pilot, vec3(2, 0, 0), vec3(-1, 0, 0)),
    ];
    const conflicts = deconflict(c, 5);
    expect(conflicts.filter((x) => x.kind === "separation")).toHaveLength(1);
    expect(conflicts.filter((x) => x.kind === "predicted")).toEqual([]);
  });

  test("stationary units never produce a prediction", () => {
    const c = [claim("a", pilot, vec3(0, 0, 0)), claim("b", pilot, vec3(500, 0, 0))];
    expect(deconflict(c, 5).filter((x) => x.kind === "predicted")).toEqual([]);
  });
});

describe("determinism", () => {
  test("produces the same conflicts across calls", () => {
    const c = [
      claim("a", agent("g1"), vec3(0, 0, 0), vec3(5, 0, 0)),
      claim("a", agent("g2"), vec3(0, 0, 0)),
      claim("b", pilot, vec3(1, 0, 0)),
    ];
    expect(deconflict(c, 5)).toEqual(deconflict(c, 5));
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/deconflict.test.ts`
Expected: FAIL — `Claim` no longer matches (it took `at: LatLng` and `altRelM`, now takes `at: Vec3` and `velocity`).

- [ ] **Step 3: Rewrite the implementation**

Replace `packages/commands/src/deconflict.ts` ENTIRELY:
```ts
// Deconfliction — the platform's reason to exist.
//
// A unit with onboard intelligence still sees only its own situation. Noticing that two
// agents have both claimed unit 7, or that two independently-planned routes converge on
// the same airspace, is inherently central work that no amount of edge AI removes.
//
// Claims are expressed in a local ENU frame, so separation is a plain vector norm and
// altitude is not a special case. With velocity available, conflicts can also be
// predicted before they happen — which is the difference between deconfliction and
// collision reporting.

import { closestApproach, DEFAULT_HORIZON_S } from "./cpa.js";
import type { Issuer } from "./command.js";
import { norm, sub, type Vec3 } from "./vec3.js";
import type { Meters, UnitId } from "./types.js";

/** One party's intent to place one unit somewhere, with its current motion. */
export type Claim = {
  unitId: UnitId;
  owner: Issuer;
  /** Position in the operation's ENU frame, metres. */
  at: Vec3;
  /** Velocity in the same frame, m/s. Zero for a unit that is not moving. */
  velocity: Vec3;
};

export type Conflict =
  | { kind: "contested_unit"; unitId: UnitId; message: string }
  | { kind: "separation"; unitIds: [UnitId, UnitId]; distanceM: number; message: string }
  | {
      kind: "predicted";
      unitIds: [UnitId, UnitId];
      inSeconds: number;
      distanceM: number;
      message: string;
    };

const ownerLabel = (o: Issuer): string => (o.kind === "pilot" ? "pilot" : o.agentId);

export function deconflict(
  claims: readonly Claim[],
  minSpacingM: Meters,
  horizonSeconds: number = DEFAULT_HORIZON_S,
): Conflict[] {
  const conflicts: Conflict[] = [];

  // --- Contested units: two agents claiming the same unit. ---
  //
  // A pilot claim is not a conflict — the pilot always preempts, which is the rule that
  // makes operator-versus-agent contention impossible by construction.
  const byUnit = new Map<UnitId, Claim[]>();
  for (const c of claims) {
    const list = byUnit.get(c.unitId);
    if (list) list.push(c);
    else byUnit.set(c.unitId, [c]);
  }
  for (const [unitId, list] of byUnit) {
    if (list.some((c) => c.owner.kind === "pilot")) continue;
    const agents = [...new Set(list.map((c) => ownerLabel(c.owner)))];
    if (agents.length > 1) {
      conflicts.push({
        kind: "contested_unit",
        unitId,
        message: `contested_unit: ${unitId} claimed by ${agents.join(" and ")}`,
      });
    }
  }

  // --- Separation, present and predicted. ---
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i]!;
      const b = claims[j]!;
      if (a.unitId === b.unitId) continue;

      const now = norm(sub(b.at, a.at));
      if (now < minSpacingM) {
        conflicts.push({
          kind: "separation",
          unitIds: [a.unitId, b.unitId],
          distanceM: now,
          message: `separation: ${a.unitId} and ${b.unitId} are ${now.toFixed(1)} m apart, floor is ${minSpacingM} m`,
        });
        // Already breached — reporting a prediction as well would be noise.
        continue;
      }

      const cpa = closestApproach(
        { p: a.at, v: a.velocity },
        { p: b.at, v: b.velocity },
        horizonSeconds,
      );
      // t === 0 means they are separating or stationary; that is the present case,
      // already handled above.
      if (cpa.tSeconds > 0 && cpa.distanceM < minSpacingM) {
        conflicts.push({
          kind: "predicted",
          unitIds: [a.unitId, b.unitId],
          inSeconds: cpa.tSeconds,
          distanceM: cpa.distanceM,
          message: `predicted: ${a.unitId} and ${b.unitId} converge to ${cpa.distanceM.toFixed(1)} m in ${cpa.tSeconds.toFixed(0)} s, floor is ${minSpacingM} m`,
        });
      }
    }
  }

  return conflicts;
}
```

- [ ] **Step 4: Verify**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/deconflict.test.ts && npx tsc --noEmit`
Expected: PASS — 14 tests; typecheck clean.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/deconflict.ts packages/commands/src/deconflict.test.ts
git commit -m "feat(commands): 3D separation and predicted-conflict warnings"
```

---

## Task 8: `plan()` computes in-frame

**Files:**
- Modify: `packages/commands/src/plan.ts`
- Modify: `packages/commands/src/plan.test.ts`

`form_up` gains per-unit altitude, which is what makes `stack` real.

- [ ] **Step 1: Add the tests**

Append to `packages/commands/src/plan.test.ts`:
```ts
describe("form_up in three dimensions", () => {
  test("a level formation leaves altitude unchanged", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "wedge", at: DEST },
      world,
    );
    for (const t of targets) expect(t.altRelM).toBeNull();
  });

  test("stack assigns every unit an explicit altitude, including the base layer", () => {
    // Units sit at altRelM 10 in the fixture and the multicopter spacing is 20 m, so
    // the layers land at 10 / 30 / 50. The base unit gets an explicit 10 rather than
    // null — a vertical formation commands the whole stack, not just the upper layers.
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    expect(targets.every((t) => t.altRelM !== null)).toBe(true);
    const alts = targets.map((t) => t.altRelM!).sort((x, y) => x - y);
    expect(alts).toEqual([10, 30, 50]);
  });

  test("stack puts every unit on the same ground position", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    for (const t of targets) {
      expect(distanceMeters(t.at!.lat, t.at!.lng, DEST.lat, DEST.lng)).toBeLessThan(1);
    }
  });

  test("stack altitudes are all inside a 120 m ceiling for a small group", () => {
    // Guards against a stack that silently plans through the envelope's ceiling.
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "stack", at: DEST },
      world,
    );
    for (const t of targets) expect(t.altRelM!).toBeLessThan(120);
  });
});
```

- [ ] **Step 2: Run to verify the new tests fail**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/plan.test.ts`
Expected: the 4 new tests fail (`stack` currently produces `altRelM: null` for every unit); the existing 23 still pass.

- [ ] **Step 3: Rework the `form_up` branch**

In `packages/commands/src/plan.ts`, replace the import of `getFormationPositions` with:
```ts
import { bodyToENU, frameAt, fromENU } from "./frame.js";
import { formationOffsets } from "./formationOffsets.js";
```
Change the `./slots.js` import from `assignNearestSlots` to `assignSlotIndices`, and keep
`clampSpacingForVehicle` and `DEFAULT_SPACING_M` from `./formationGeometry.js`. If
`assignNearestSlots` is then unused, remove it from the import — `noUnusedLocals` is not
on, but a stale import is noise.

Replace the `case "form_up":` block with:
```ts
    case "form_up": {
      const positioned = units.map((u) => {
        const p = requirePosition(u);
        return { id: u.id, lat: p.lat, lng: p.lng };
      });
      const from = centroidOf(positioned.map((p) => ({ lat: p.lat, lng: p.lng })));
      const center = command.at ?? from;
      // Bearing is derived, never supplied: the formation faces the way it is
      // travelling, or north when forming up in place.
      const facing = command.at ? getBearing(from.lat, from.lng, command.at.lat, command.at.lng) : 0;
      const spacingM = spacingFor(units);

      // Build the shape in the body frame, rotate it by the heading, and anchor it at
      // the formation centre. Altitude falls out of the same maths — a formation with a
      // vertical component needs no special handling here.
      const frame = frameAt({ lat: center.lat, lng: center.lng, altM: 0 });
      const slots = formationOffsets(command.shape, units.length, spacingM, units.length)
        .map((body) => fromENU(frame, bodyToENU(facing, body)));

      // Assign by INDEX, not by matching ground positions. A vertical formation puts
      // several slots on the same lat/lng — `stack` puts all of them there — so keying
      // slots by their ground position would collapse them into one.
      const idx = assignSlotIndices(
        positioned,
        slots.map((g) => ({ lat: g.lat, lng: g.lng })),
      );

      // Whether this shape has any vertical extent at all. Decided once for the whole
      // formation: a level shape leaves altitude untouched, a vertical one commands
      // every unit explicitly — including the one whose offset happens to be zero.
      const hasVertical = slots.some((g) => g.altM !== 0);

      return units.map((u, i) => {
        const j = idx[i]!;
        // A unit with no slot keeps its current position (more units than slots).
        const slot = j >= 0 ? slots[j]! : null;
        const p = positioned[i]!;
        return {
          unitId: u.id,
          at: slot ? { lat: slot.lat, lng: slot.lng } : { lat: p.lat, lng: p.lng },
          // Layers are measured from the group's current altitude, so a stack climbs
          // above where the units already are rather than from the ground.
          altRelM: hasVertical && slot ? u.altRelM + slot.altM : null,
          facingDeg: facing,
        };
      });
    }
```

- [ ] **Step 4: Verify**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/plan.test.ts`
Expected: PASS — 27 tests (23 existing + 4 new). **If any of the 23 existing tests fail, the refactor changed behaviour — STOP and report which.**

Then `cd ~/Projects/scdrone && npm test && npm run typecheck`.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/plan.ts packages/commands/src/plan.test.ts
git commit -m "feat(commands): plan() computes formations in-frame with per-unit altitude"
```

---

## Task 9: Barrel, and prove nothing regressed in flight

**Files:**
- Modify: `packages/commands/src/index.ts`
- Modify: `packages/commands/src/index.test.ts`

- [ ] **Step 1: Export the new surface**

Add to `packages/commands/src/index.ts`:
```ts
export {
  add, cross, dot, norm, scale, sub, vec3, ZERO,
  type Vec3,
} from "./vec3.js";

export {
  bodyToENU, frameAt, fromENU, toENU,
  type Frame, type Geo,
} from "./frame.js";

export { formationOffsets } from "./formationOffsets.js";

export { closestApproach, DEFAULT_HORIZON_S, type Approach, type Kinematic } from "./cpa.js";
```

- [ ] **Step 2: Add surface tests**

Append to `packages/commands/src/index.test.ts` inside `describe("public surface", ...)`:
```ts
  test("exports vector arithmetic", () => {
    expect(api.vec3).toBeTypeOf("function");
    expect(api.norm).toBeTypeOf("function");
    expect(api.ZERO).toEqual({ e: 0, n: 0, u: 0 });
  });

  test("exports the ENU frame", () => {
    expect(api.frameAt).toBeTypeOf("function");
    expect(api.toENU).toBeTypeOf("function");
    expect(api.fromENU).toBeTypeOf("function");
    expect(api.bodyToENU).toBeTypeOf("function");
  });

  test("exports formation offsets and conflict prediction", () => {
    expect(api.formationOffsets).toBeTypeOf("function");
    expect(api.closestApproach).toBeTypeOf("function");
  });
```

- [ ] **Step 3: Full workspace verification**

```bash
cd ~/Projects/scdrone && npm test && npm run typecheck && npm run build
```
Expected: all pass; typecheck exit 0; build emits declarations. Report the counts — roughly 226 in commands and 76 in runtime.

Also confirm the package is still dependency-free:
```bash
node -e "const d=require('./packages/commands/package.json').dependencies||{};console.log(Object.keys(d).length?'FAIL '+Object.keys(d):'PASS zero runtime dependencies')"
```

- [ ] **Step 4: Fly it**

The point of a kinematic model is that flight behaviour is unchanged except where intended. Bring up the full stack (SITL → MAVProxy → bridge → web, per `scripts/dev-up.sh`) and run:

```bash
cd ~/Projects/scdrone && node scripts/sitl-smoke.mjs
```
Expected: **all five stages pass**, exactly as they did at the end of Plan 2. Any regression here is a real defect in the refactor.

Then fly the new capability. With SITL airborne, command a stack and confirm the altitude actually differs per unit:
```bash
UID1=$(docker compose exec -T postgres psql -U scdrone -d scdrone -t -A -c "SELECT id FROM units WHERE name='SITL-1'")
curl -s -X POST http://127.0.0.1:3210/api/command -H 'Content-Type: application/json' \
  -d "{\"tool\":{\"name\":\"form_up\",\"args\":{\"units\":[\"$UID1\"],\"shape\":\"stack\"}}}"
```
A single unit stacks to offset 0, so this should pass with `altRelM` unchanged — it proves the path works without needing two airborne aircraft. **Report the response.**

Then confirm velocity is reaching the world model:
```bash
curl -s http://127.0.0.1:3210/api/command
```
(The `GET` handler does not surface velocity yet — that is Plan 4's job. Instead check the raw telemetry:)
```bash
timeout 8 node -e "
const mqtt=require('mqtt');const c=mqtt.connect('mqtt://127.0.0.1:1884');
c.on('connect',()=>c.subscribe('telemetry/drone/+'));
c.on('message',(t,m)=>{const p=JSON.parse(m.toString());
  console.log('vel n/e/d:',p.vel_n_m_s,p.vel_e_m_s,p.vel_d_m_s);process.exit(0);});"
```

Clean up: `pkill -f arducopter; pkill -f mavproxy.py; pkill -f "packages/bridge/src/bridge.js"; pkill -f "next dev -p 3210"`

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/index.ts packages/commands/src/index.test.ts
git commit -m "feat(commands): export the kinematic surface"
```

---

## Spec coverage

| Spec section | Covered by |
|---|---|
| §3.4 `plan()` — amended to the kinematic model | Task 1 (amendment), Task 8 (implementation) |
| §3.4 `dispatch()` — unchanged | Nothing. `UnitTarget` stays positional by design. |
| §4.4 Deconfliction — now 3D and predictive | Task 7 |
| §7 Port manifest — bridge telemetry | Task 6 (telemetry path only; command sequences untouched) |
| §5 Map and renderer | **Plan 4** — will consume `Vec3` positions and velocity for dead reckoning |
| §4.1–4.2 Agent delegation | **Plan 5** (was Plan 4) |

---

## Done criteria

- [ ] `npm test` passes — expect roughly **300 tests** (~226 in commands, ~76 in runtime), 0 failures
- [ ] `npm run typecheck` exits 0 across all workspaces
- [ ] `packages/commands` still has zero runtime dependencies
- [ ] All 19 original `formationGeometry` tests pass **unchanged** — the refactor did not alter 2D behaviour
- [ ] All 23 original `plan` tests pass **unchanged**
- [ ] The bridge diff against FLAI shows only the three Plan 2 edits plus the two telemetry additions — no command handler touched
- [ ] `scripts/sitl-smoke.mjs` passes all five stages, as it did at the end of Plan 2
- [ ] Live telemetry carries `vel_n_m_s` / `vel_e_m_s` / `vel_d_m_s`

**Next:** Plan 4 — MapLibre + canvas renderer, marquee select, control groups, ghost preview, with dead reckoning off the velocity vector.
