# scdrone Plan 1 — `packages/commands` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `packages/commands` — the dependency-free core library defining scdrone's command vocabulary, formation geometry, pure `plan()` resolver, policy envelope, and deconfliction — with a complete test suite.

**Architecture:** Every function in this package is pure: inputs to outputs, no I/O, no clock, no randomness (the one pseudo-random formation takes an explicit seed). This is what makes the whole system testable and what lets the browser call `plan()` for ghost previews while the server calls the identical function for dispatch. Nothing here imports from any other scdrone package.

**Tech Stack:** TypeScript 5.7 (ESM, strict), npm workspaces, Vitest.

**Source material:** Geometry and slot-assignment code is ported from `~/Projects/FLAI_GCS_Version/frontend/src/lib/`. Paths are given per task. Port means *copy the algorithm, rewrite the module boundary* — the originals carry app-specific imports that must not come along.

**Spec:** `docs/superpowers/specs/2026-08-18-scdrone-design.md` §3, §4.3, §4.4.

---

## File Structure

| File | Responsibility |
|---|---|
| `packages/commands/src/types.ts` | `LatLng`, `UnitId`, `Meters`, `Bearing`, branded id helpers. No logic. |
| `packages/commands/src/geodesy.ts` | `movePoint`, `distanceMeters`, `getBearing`, `offsetMeters`. Spherical-earth primitives. |
| `packages/commands/src/formations.ts` | `FORMATION_IDS`, `FORMATION_LABELS`, aliases, `normalizeFormationId`. Catalogue only. |
| `packages/commands/src/formationGeometry.ts` | `getFormationPositions` — formation shape → slot coordinates. |
| `packages/commands/src/hungarian.ts` | Min-sum assignment solver. Standalone algorithm. |
| `packages/commands/src/slots.ts` | `assignSlotIndices`, `assignNearestSlots` — drones → slots, non-crossing. |
| `packages/commands/src/world.ts` | `Unit`, `UnitTier`, `WorldState`, `unitsById` lookup. |
| `packages/commands/src/command.ts` | The `Command` union, `Order`, `UnitTarget`, `Verb`. |
| `packages/commands/src/plan.ts` | `plan(command, world) → UnitTarget[]`. The pure executor half. |
| `packages/commands/src/envelope.ts` | `Envelope`, `check(order, envelope, world) → Verdict`. |
| `packages/commands/src/deconflict.ts` | `deconflict(targets, world, envelope) → Conflict[]`. |
| `packages/commands/src/tools.ts` | `commandTools()` — OpenAI tool schemas generated from the `Command` union. |
| `packages/commands/src/index.ts` | Barrel export. The package's entire public surface. |

Each `.ts` file has a sibling `.test.ts`.

---

## Task 1: Workspace scaffold

**Files:**
- Create: `package.json`, `tsconfig.base.json`, `.gitignore` (exists — verify)
- Create: `packages/commands/package.json`, `packages/commands/tsconfig.json`, `packages/commands/vitest.config.ts`

- [ ] **Step 1: Create the root workspace manifest**

`package.json`:
```json
{
  "name": "scdrone",
  "private": true,
  "type": "module",
  "workspaces": ["packages/*", "apps/*"],
  "scripts": {
    "test": "npm run test --workspaces --if-present",
    "typecheck": "npm run typecheck --workspaces --if-present",
    "build": "npm run build --workspaces --if-present"
  },
  "devDependencies": {
    "typescript": "^5.7.2"
  }
}
```

- [ ] **Step 2: Create the shared TypeScript config**

`tsconfig.base.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2022"],
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "noImplicitOverride": true,
    "isolatedModules": true,
    "verbatimModuleSyntax": true,
    "declaration": true,
    "declarationMap": true,
    "sourceMap": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  }
}
```

`noUncheckedIndexedAccess` is deliberate: this package is full of array indexing over slot lists, and the compiler catching an off-by-one there is worth the extra `!` assertions.

- [ ] **Step 3: Create the commands package manifest**

`packages/commands/package.json`:
```json
{
  "name": "@scdrone/commands",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": {
    ".": "./src/index.ts"
  },
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "typecheck": "tsc --noEmit",
    "build": "tsc"
  },
  "devDependencies": {
    "vitest": "^2.1.8"
  }
}
```

The package has **zero runtime dependencies**. That is a permanent constraint, not a current state — if a task ever needs one, stop and reconsider the design.

`packages/commands/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src"
  },
  "include": ["src/**/*"],
  "exclude": ["src/**/*.test.ts"]
}
```

`packages/commands/vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
});
```

- [ ] **Step 4: Install and verify the toolchain**

Run:
```bash
cd ~/Projects/scdrone && npm install
```
Expected: resolves and writes `package-lock.json`, creates `node_modules/`. No errors.

- [ ] **Step 5: Verify the empty test suite runs**

Create `packages/commands/src/index.ts` with a single line so the package is not empty:
```ts
export const VERSION = "0.0.0";
```

Create `packages/commands/src/index.test.ts`:
```ts
import { expect, test } from "vitest";
import { VERSION } from "./index.js";

test("package loads", () => {
  expect(VERSION).toBe("0.0.0");
});
```

Run: `cd ~/Projects/scdrone && npm test`
Expected: `1 passed`.

Note the `.js` extension in the import despite the file being `.ts` — that's required by `moduleResolution: bundler` with `verbatimModuleSyntax`. Every intra-package import in this plan follows the same convention.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add -A
git commit -m "chore: npm workspace scaffold with @scdrone/commands package"
```

---

## Task 2: Geodesy primitives

**Files:**
- Create: `packages/commands/src/types.ts`
- Create: `packages/commands/src/geodesy.ts`
- Test: `packages/commands/src/geodesy.test.ts`

**Ported from:** `FLAI_GCS_Version/frontend/src/lib/formationPositions.ts` (lines 7–30, 67–82)

- [ ] **Step 1: Write `types.ts`** (no test — it is types only, verified by compilation)

```ts
/** Latitude/longitude in decimal degrees, WGS84. */
export type LatLng = { lat: number; lng: number };

/** Metres. */
export type Meters = number;

/** Compass bearing in degrees. 0 = north, 90 = east. Always normalised to [0, 360). */
export type Bearing = number;

/** Opaque unit identifier. A UUID in practice; never parsed. */
export type UnitId = string;

/** Opaque agent identifier. */
export type AgentId = string;

/** Opaque order identifier. */
export type OrderId = string;
```

- [ ] **Step 2: Write the failing test**

`packages/commands/src/geodesy.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing, movePoint, offsetMeters } from "./geodesy.js";

// Reference point: Ottawa city hall, chosen because it is far from the equator,
// the prime meridian, and the poles — so a sign error in any term shows up.
const REF = { lat: 45.4215, lng: -75.6972 };

describe("distanceMeters", () => {
  test("is zero for identical points", () => {
    expect(distanceMeters(REF.lat, REF.lng, REF.lat, REF.lng)).toBe(0);
  });

  test("matches a known one-degree-of-latitude distance", () => {
    // One degree of latitude is ~111.19 km on a sphere of radius 6371 km.
    const d = distanceMeters(45, 0, 46, 0);
    expect(d).toBeGreaterThan(111_000);
    expect(d).toBeLessThan(111_400);
  });

  test("is symmetric", () => {
    const ab = distanceMeters(45, -75, 46, -74);
    const ba = distanceMeters(46, -74, 45, -75);
    expect(ab).toBeCloseTo(ba, 6);
  });
});

describe("getBearing", () => {
  test("due north is 0", () => {
    expect(getBearing(45, -75, 46, -75)).toBeCloseTo(0, 4);
  });

  test("due east is 90 at formation scale", () => {
    // ~79 m baseline — the scale this library actually operates at.
    expect(getBearing(45, -75, 45, -74.999)).toBeCloseTo(90, 2);
  });

  test("due south is 180", () => {
    expect(getBearing(46, -75, 45, -75)).toBeCloseTo(180, 4);
  });

  test("due west is 270 at formation scale", () => {
    expect(getBearing(45, -74.999, 45, -75)).toBeCloseTo(270, 2);
  });

  test("a parallel is not a great circle away from the equator", () => {
    // Heading to a point due east on the same parallel, the great-circle path bows
    // poleward, so the INITIAL bearing is under 90. This is correct spherical geometry,
    // not an error — at a 78.7 km baseline the deviation is ~0.354 degrees. Asserted
    // explicitly so the behaviour is documented rather than rediscovered as a bug.
    expect(getBearing(45, -75, 45, -74)).toBeCloseTo(89.6464, 3);
    // The clincher: at the equator the parallel IS a great circle, so it is exactly 90.
    expect(getBearing(0, -75, 0, -74)).toBeCloseTo(90, 9);
  });

  test("never returns a negative bearing", () => {
    for (let deg = 0; deg < 360; deg += 15) {
      const [lat, lng] = movePoint(REF.lat, REF.lng, deg, 500);
      const b = getBearing(REF.lat, REF.lng, lat, lng);
      expect(b).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThan(360);
    }
  });
});

describe("movePoint", () => {
  test("moving 100 m then measuring gives back 100 m", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 42, 100);
    expect(distanceMeters(REF.lat, REF.lng, lat, lng)).toBeCloseTo(100, 3);
  });

  test("round-trips: move out and back returns to origin", () => {
    const [lat1, lng1] = movePoint(REF.lat, REF.lng, 30, 250);
    const [lat2, lng2] = movePoint(lat1, lng1, 210, 250);
    expect(distanceMeters(REF.lat, REF.lng, lat2, lng2)).toBeLessThan(0.01);
  });

  test("preserves the bearing it was given", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 137, 800);
    expect(getBearing(REF.lat, REF.lng, lat, lng)).toBeCloseTo(137, 2);
  });

  test("zero distance is a no-op", () => {
    const [lat, lng] = movePoint(REF.lat, REF.lng, 90, 0);
    expect(lat).toBeCloseTo(REF.lat, 9);
    expect(lng).toBeCloseTo(REF.lng, 9);
  });
});

describe("offsetMeters", () => {
  test("north offset increases latitude only", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 100, 0);
    expect(lat).toBeGreaterThan(REF.lat);
    expect(lng).toBeCloseTo(REF.lng, 6);
  });

  test("east offset increases longitude only", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 0, 100);
    expect(lng).toBeGreaterThan(REF.lng);
    expect(lat).toBeCloseTo(REF.lat, 6);
  });

  test("north+east lands at the expected diagonal distance", () => {
    const [lat, lng] = offsetMeters(REF.lat, REF.lng, 30, 40);
    // 3-4-5 triangle: 50 m.
    expect(distanceMeters(REF.lat, REF.lng, lat, lng)).toBeCloseTo(50, 1);
  });
});
```

- [ ] **Step 3: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/geodesy.test.ts`
Expected: FAIL — `Failed to resolve import "./geodesy.js"`.

- [ ] **Step 4: Write the implementation**

`packages/commands/src/geodesy.ts`:
```ts
// Spherical-earth geodesy. Accurate to ~0.5% versus WGS84 ellipsoid math, which is
// far below GPS error at the distances a drone formation spans. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.

const EARTH_RADIUS_M = 6_371_000;

const toRad = (deg: number): number => (deg * Math.PI) / 180;
const toDeg = (rad: number): number => (rad * 180) / Math.PI;

/** Great-circle distance in metres (haversine). */
export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_M * c;
}

/** Initial bearing from point 1 to point 2, in degrees. 0 = north, normalised to [0, 360). */
export function getBearing(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLambda = toRad(lng2 - lng1);
  const y = Math.sin(dLambda) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
  const deg = toDeg(Math.atan2(y, x));
  return deg < 0 ? deg + 360 : deg;
}

/** Project a point along a bearing for a distance. Returns [lat, lng]. */
export function movePoint(
  lat: number,
  lng: number,
  bearingDeg: number,
  distanceM: number,
): [number, number] {
  const phi1 = toRad(lat);
  const lambda1 = toRad(lng);
  const theta = toRad(bearingDeg);
  const delta = distanceM / EARTH_RADIUS_M;
  const phi2 = Math.asin(
    Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta),
  );
  const lambda2 =
    lambda1 +
    Math.atan2(
      Math.sin(theta) * Math.sin(delta) * Math.cos(phi1),
      Math.cos(delta) - Math.sin(phi1) * Math.sin(phi2),
    );
  return [toDeg(phi2), toDeg(lambda2)];
}

/** Offset a point by metres north and metres east. Returns [lat, lng]. */
export function offsetMeters(
  lat: number,
  lng: number,
  northM: number,
  eastM: number,
): [number, number] {
  const [latN, lngN] = movePoint(lat, lng, 0, northM);
  return movePoint(latN, lngN, 90, eastM);
}
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/geodesy.test.ts`
Expected: PASS — 16 tests.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/types.ts packages/commands/src/geodesy.ts packages/commands/src/geodesy.test.ts
git commit -m "feat(commands): geodesy primitives ported from FLAI"
```

---

## Task 3: Formation catalogue

**Files:**
- Create: `packages/commands/src/formations.ts`
- Test: `packages/commands/src/formations.test.ts`

**Ported from:** `FLAI_GCS_Version/frontend/src/lib/formationPositions.ts` (lines 84–126)

- [ ] **Step 1: Write the failing test**

`packages/commands/src/formations.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import {
  FORMATION_IDS,
  FORMATION_LABELS,
  normalizeFormationId,
  type FormationId,
} from "./formations.js";

describe("FORMATION_IDS", () => {
  test("every id has a display label", () => {
    for (const id of FORMATION_IDS) {
      expect(FORMATION_LABELS[id]).toBeTruthy();
    }
  });

  test("labels contain no ids not in the catalogue", () => {
    expect(Object.keys(FORMATION_LABELS).sort()).toEqual([...FORMATION_IDS].sort());
  });
});

describe("normalizeFormationId", () => {
  test("accepts canonical ids unchanged", () => {
    for (const id of FORMATION_IDS) {
      expect(normalizeFormationId(id)).toBe(id);
    }
  });

  test("is case- and whitespace-insensitive", () => {
    expect(normalizeFormationId("  WEDGE ")).toBe("wedge");
    expect(normalizeFormationId("Echelon_Left")).toBe("echelon_left");
  });

  test("resolves natural-language aliases", () => {
    const cases: Array<[string, FormationId]> = [
      ["line", "column"],
      ["stack", "column"],
      ["arrow", "v"],
      ["v formation", "v"],
      ["v-formation", "v"],
      ["arrowhead", "wedge"],
      ["diamond", "square"],
      ["grid", "square"],
    ];
    for (const [input, expected] of cases) {
      expect(normalizeFormationId(input)).toBe(expected);
    }
  });

  test("returns null for unknown input rather than throwing", () => {
    expect(normalizeFormationId("banana")).toBeNull();
    expect(normalizeFormationId("")).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formations.test.ts`
Expected: FAIL — `Failed to resolve import "./formations.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/formations.ts`:
```ts
// The formation catalogue. This is the LLM's entire vocabulary for shape — the model
// emits one of these ids and never a coordinate. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.

export const FORMATION_IDS = [
  "column",
  "sweep",
  "v",
  "wedge",
  "scattered",
  "square",
  "echelon_left",
  "echelon_right",
] as const;

export type FormationId = (typeof FORMATION_IDS)[number];

/** Pilot-facing display names. Single source of truth for UI copy. */
export const FORMATION_LABELS: Record<FormationId, string> = {
  column: "Column",
  sweep: "Sweep",
  v: "V",
  wedge: "Arrowhead",
  scattered: "Scattered",
  square: "Grid",
  echelon_left: "Diagonal left",
  echelon_right: "Diagonal right",
};

/** Natural-language aliases → canonical id. Keys must be lowercase. */
const FORMATION_ALIASES: Record<string, FormationId> = {
  arrow: "v",
  arrowhead: "wedge",
  line: "column",
  stack: "column",
  diamond: "square",
  grid: "square",
  "v-formation": "v",
  "v formation": "v",
};

const CANONICAL = new Set<string>(FORMATION_IDS);

/**
 * Normalise a free-text formation name to a canonical id.
 * Returns null on no match; callers decide whether that is an error.
 */
export function normalizeFormationId(raw: string): FormationId | null {
  const key = raw.trim().toLowerCase();
  if (CANONICAL.has(key)) return key as FormationId;
  return FORMATION_ALIASES[key] ?? null;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formations.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/formations.ts packages/commands/src/formations.test.ts
git commit -m "feat(commands): formation catalogue and alias normalisation"
```

---

## Task 4: Formation geometry

**Files:**
- Create: `packages/commands/src/formationGeometry.ts`
- Test: `packages/commands/src/formationGeometry.test.ts`

**Ported from:** `FLAI_GCS_Version/frontend/src/lib/formationPositions.ts` (lines 128–235)

- [ ] **Step 1: Write the failing test**

`packages/commands/src/formationGeometry.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing } from "./geodesy.js";
import { FORMATION_IDS } from "./formations.js";
import { DEFAULT_SPACING_M, getFormationPositions } from "./formationGeometry.js";

const C = { lat: 45.4215, lng: -75.6972 };

/** Distance of every returned slot from the formation centre. */
const radii = (pts: ReadonlyArray<readonly [number, number]>): number[] =>
  pts.map(([lat, lng]) => distanceMeters(C.lat, C.lng, lat, lng));

describe("contract shared by every formation", () => {
  test("returns exactly `count` slots", () => {
    for (const id of FORMATION_IDS) {
      for (const count of [1, 2, 3, 5, 9]) {
        expect(getFormationPositions(C.lat, C.lng, id, count, 0, 20, 7)).toHaveLength(count);
      }
    }
  });

  test("returns an empty array for count <= 0", () => {
    for (const id of FORMATION_IDS) {
      expect(getFormationPositions(C.lat, C.lng, id, 0, 0, 20, 7)).toEqual([]);
      expect(getFormationPositions(C.lat, C.lng, id, -3, 0, 20, 7)).toEqual([]);
    }
  });

  test("produces finite coordinates", () => {
    for (const id of FORMATION_IDS) {
      for (const [lat, lng] of getFormationPositions(C.lat, C.lng, id, 6, 137, 25, 7)) {
        expect(Number.isFinite(lat)).toBe(true);
        expect(Number.isFinite(lng)).toBe(true);
      }
    }
  });

  test("scales with spacing: doubling spacing roughly doubles the spread", () => {
    for (const id of FORMATION_IDS) {
      if (id === "scattered") continue; // seeded jitter, asserted separately
      const tight = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 10, 7));
      const wide = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 20, 7));
      const tightMax = Math.max(...tight);
      const wideMax = Math.max(...wide);
      if (tightMax < 0.001) continue; // single-slot degenerate case
      expect(wideMax / tightMax).toBeCloseTo(2, 1);
    }
  });

  test("rotating by bearing preserves every slot's distance from centre", () => {
    for (const id of FORMATION_IDS) {
      const north = radii(getFormationPositions(C.lat, C.lng, id, 6, 0, 20, 7)).sort((a, b) => a - b);
      const east = radii(getFormationPositions(C.lat, C.lng, id, 6, 90, 20, 7)).sort((a, b) => a - b);
      for (let i = 0; i < north.length; i++) {
        expect(east[i]!).toBeCloseTo(north[i]!, 1);
      }
    }
  });
});

describe("column", () => {
  test("trails directly behind the leader along the reciprocal bearing", () => {
    const pts = getFormationPositions(C.lat, C.lng, "column", 3, 0, 20);
    // Leader sits on the centre.
    expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(0, 3);
    // Followers are due south (behind a north-facing formation) at 20 m intervals.
    expect(distanceMeters(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(20, 1);
    expect(distanceMeters(C.lat, C.lng, pts[2]![0], pts[2]![1])).toBeCloseTo(40, 1);
    expect(getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(180, 1);
  });

  test("follows the bearing it is given", () => {
    const pts = getFormationPositions(C.lat, C.lng, "column", 2, 90, 20);
    // Facing east, the follower trails to the west.
    expect(getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(270, 1);
  });
});

describe("sweep", () => {
  test("is a centred line abreast, perpendicular to bearing", () => {
    const pts = getFormationPositions(C.lat, C.lng, "sweep", 3, 0, 20);
    // Middle slot is on the centre; outer slots are due east and due west.
    expect(distanceMeters(C.lat, C.lng, pts[1]![0], pts[1]![1])).toBeCloseTo(0, 3);
    expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(20, 1);
    expect(getBearing(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(270, 1);
    expect(getBearing(C.lat, C.lng, pts[2]![0], pts[2]![1])).toBeCloseTo(90, 1);
  });
});

describe("v and wedge", () => {
  test("place the leader at the centre", () => {
    for (const id of ["v", "wedge"] as const) {
      const pts = getFormationPositions(C.lat, C.lng, id, 5, 0, 20);
      expect(distanceMeters(C.lat, C.lng, pts[0]![0], pts[0]![1])).toBeCloseTo(0, 3);
    }
  });

  test("alternate wingmen left and right of the axis", () => {
    const pts = getFormationPositions(C.lat, C.lng, "v", 3, 0, 20);
    const b1 = getBearing(C.lat, C.lng, pts[1]![0], pts[1]![1]);
    const b2 = getBearing(C.lat, C.lng, pts[2]![0], pts[2]![1]);
    // One wingman is behind-left (bearing 180-270), the other behind-right (90-180).
    expect(b1).toBeGreaterThan(180);
    expect(b2).toBeLessThan(180);
    expect(b2).toBeGreaterThan(90);
  });

  test("wedge is shallower than v at the same spacing", () => {
    const v = radii(getFormationPositions(C.lat, C.lng, "v", 5, 0, 20));
    const wedge = radii(getFormationPositions(C.lat, C.lng, "wedge", 5, 0, 20));
    expect(Math.max(...wedge)).toBeLessThan(Math.max(...v));
  });
});

describe("echelon", () => {
  test("left and right mirror each other", () => {
    const left = radii(getFormationPositions(C.lat, C.lng, "echelon_left", 4, 0, 20));
    const right = radii(getFormationPositions(C.lat, C.lng, "echelon_right", 4, 0, 20));
    for (let i = 0; i < left.length; i++) {
      expect(right[i]!).toBeCloseTo(left[i]!, 3);
    }
  });

  test("steps diagonally back on the correct side", () => {
    const l = getFormationPositions(C.lat, C.lng, "echelon_left", 2, 0, 20);
    const r = getFormationPositions(C.lat, C.lng, "echelon_right", 2, 0, 20);
    expect(getBearing(C.lat, C.lng, l[1]![0], l[1]![1])).toBeCloseTo(225, 1);
    expect(getBearing(C.lat, C.lng, r[1]![0], r[1]![1])).toBeCloseTo(135, 1);
  });
});

describe("square", () => {
  test("packs into a grid with ceil(sqrt(n)) columns", () => {
    const pts = getFormationPositions(C.lat, C.lng, "square", 9, 0, 20);
    const lats = new Set(pts.map(([lat]) => lat.toFixed(6)));
    expect(lats.size).toBe(3); // three distinct rows
  });

  test("is centred on the formation point", () => {
    const pts = getFormationPositions(C.lat, C.lng, "square", 4, 0, 20);
    const meanLat = pts.reduce((s, [lat]) => s + lat, 0) / pts.length;
    const meanLng = pts.reduce((s, [, lng]) => s + lng, 0) / pts.length;
    expect(distanceMeters(C.lat, C.lng, meanLat, meanLng)).toBeLessThan(1);
  });
});

describe("scattered", () => {
  test("is deterministic for a given seed", () => {
    const a = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    const b = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    expect(a).toEqual(b);
  });

  test("differs between seeds", () => {
    const a = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 42);
    const b = getFormationPositions(C.lat, C.lng, "scattered", 5, 0, 20, 43);
    expect(a).not.toEqual(b);
  });

  test("keeps every slot within twice the spacing of centre", () => {
    for (const r of radii(getFormationPositions(C.lat, C.lng, "scattered", 8, 0, 20, 42))) {
      expect(r).toBeLessThanOrEqual(40.001);
    }
  });
});

describe("DEFAULT_SPACING_M", () => {
  test("is used when spacing is omitted", () => {
    const explicit = getFormationPositions(C.lat, C.lng, "column", 2, 0, DEFAULT_SPACING_M);
    const implicit = getFormationPositions(C.lat, C.lng, "column", 2, 0);
    expect(implicit).toEqual(explicit);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formationGeometry.test.ts`
Expected: FAIL — `Failed to resolve import "./formationGeometry.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/formationGeometry.ts`:
```ts
// Formation shape → slot coordinates. This is the function that makes the LLM's
// symbolic output ("wedge") into geometry, and it is the reason the model never needs
// to emit a coordinate. Ported from
// FLAI_GCS_Version/frontend/src/lib/formationPositions.ts.
//
// Convention: index 0 is the leader / front. Bearing is the direction the formation
// faces; slots extend behind it. All shapes are generated in a north-facing local
// frame (north = along-track, east = cross-track) and then rotated by bearing.

import { offsetMeters } from "./geodesy.js";
import type { FormationId } from "./formations.js";

export const DEFAULT_SPACING_M = 20;

/** Minimum sane spacing per vehicle class. Fixed-wing needs a far wider envelope. */
export const VEHICLE_MIN_SPACING_M: Record<VehicleClass, number> = {
  multicopter: 3,
  rover: 3,
  fixed_wing: 50,
};

export type VehicleClass = "multicopter" | "rover" | "fixed_wing";

/** Raise a requested spacing to the floor for the given vehicle class. */
export function clampSpacingForVehicle(spacingM: number, vehicleClass: VehicleClass): number {
  return Math.max(spacingM, VEHICLE_MIN_SPACING_M[vehicleClass]);
}

/**
 * Slot coordinates for `count` units in `formation`, centred on (centerLat, centerLng).
 *
 * `scatterSeed` is required to be explicit for the "scattered" formation so this
 * function stays pure — a caller following a path passes the same seed on every tick
 * so the jitter does not reshuffle underneath the units.
 */
export function getFormationPositions(
  centerLat: number,
  centerLng: number,
  formation: FormationId,
  count: number,
  bearingDeg = 0,
  spacingM: number = DEFAULT_SPACING_M,
  scatterSeed = 0,
): Array<[number, number]> {
  if (count <= 0) return [];
  const s = spacingM;
  const out: Array<[number, number]> = [];

  const rad = (bearingDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  /** Place a slot given along-track (north) and cross-track (east) offsets in the
   *  formation's own frame, rotated into world frame by bearing. */
  const place = (northM: number, eastM: number): [number, number] =>
    offsetMeters(centerLat, centerLng, northM * cos - eastM * sin, northM * sin + eastM * cos);

  switch (formation) {
    case "column": {
      for (let i = 0; i < count; i++) out.push(place(-i * s, 0));
      return out;
    }

    case "sweep": {
      for (let i = 0; i < count; i++) out.push(place(0, (i - (count - 1) / 2) * s));
      return out;
    }

    case "v": {
      out.push(place(0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(place(-row * s, side * row * s * 0.8));
      }
      return out;
    }

    case "wedge": {
      out.push(place(0, 0));
      for (let i = 1; i < count; i++) {
        const row = Math.floor((i + 1) / 2);
        const side = i % 2 === 1 ? -1 : 1;
        out.push(place(-row * s * 0.9, side * row * s * 0.6));
      }
      return out;
    }

    case "echelon_left": {
      for (let i = 0; i < count; i++) out.push(place(-i * s * 0.7, -i * s * 0.7));
      return out;
    }

    case "echelon_right": {
      for (let i = 0; i < count; i++) out.push(place(-i * s * 0.7, i * s * 0.7));
      return out;
    }

    case "square": {
      const side = Math.ceil(Math.sqrt(count));
      for (let i = 0; i < count; i++) {
        const row = Math.floor(i / side);
        const col = i % side;
        out.push(place(-row * s + ((side - 1) * s) / 2, (col - (side - 1) / 2) * s));
      }
      return out;
    }

    case "scattered": {
      // Golden-angle spiral with a seeded radius jitter. Deterministic in `scatterSeed`.
      for (let i = 0; i < count; i++) {
        const angle = ((scatterSeed + i * 137.5) % 360) * (Math.PI / 180);
        const r = s * (0.5 + ((scatterSeed + i * 73) % 50) / 50);
        out.push(place(Math.cos(angle) * r, Math.sin(angle) * r));
      }
      return out;
    }
  }
}
```

The `switch` has no `default` branch on purpose: `FormationId` is a closed union, so adding a
formation to the catalogue without implementing its geometry becomes a compile error rather
than a silent fallback to column.

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/formationGeometry.test.ts`
Expected: PASS — 19 tests.

- [ ] **Step 5: Verify the exhaustiveness guarantee**

Temporarily add `"box"` to `FORMATION_IDS` in `formations.ts`, then run:
`cd ~/Projects/scdrone/packages/commands && npx tsc --noEmit`
Expected: FAIL — `Function lacks ending return statement and return type does not include 'undefined'`.
Remove `"box"` again and re-run typecheck. Expected: clean.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/formationGeometry.ts packages/commands/src/formationGeometry.test.ts
git commit -m "feat(commands): formation geometry with exhaustive shape switch"
```

---

## Task 5: Hungarian assignment solver

**Files:**
- Create: `packages/commands/src/hungarian.ts`
- Test: `packages/commands/src/hungarian.test.ts`

**Ported from:** `FLAI_GCS_Version/frontend/src/lib/map/hungarian.ts`

The Kuhn-Munkres min-sum assignment algorithm, O(n^3). The full implementation is given in
Step 3 — do not reimplement it from memory, and do not restructure it to satisfy a linter.

- [ ] **Step 1: Write the failing test**

`packages/commands/src/hungarian.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { hungarian } from "./hungarian.js";

/** Total cost of an assignment, for asserting optimality. */
const costOf = (matrix: number[][], assign: number[]): number =>
  assign.reduce((sum, j, i) => (j >= 0 ? sum + matrix[i]![j]! : sum), 0);

describe("hungarian", () => {
  test("handles the empty matrix", () => {
    expect(hungarian([])).toEqual([]);
  });

  test("assigns a 1x1 matrix", () => {
    expect(hungarian([[5]])).toEqual([0]);
  });

  test("picks the cheap diagonal over the expensive one", () => {
    const m = [
      [1, 9],
      [9, 1],
    ];
    expect(hungarian(m)).toEqual([0, 1]);
  });

  test("picks the anti-diagonal when it is cheaper", () => {
    const m = [
      [9, 1],
      [1, 9],
    ];
    expect(hungarian(m)).toEqual([1, 0]);
  });

  test("finds the true minimum, not the greedy choice", () => {
    // Greedy takes row 0 → col 0 (cost 1), forcing row 1 → col 1 (cost 100): total 101.
    // Optimal is row 0 → col 1 (2) and row 1 → col 0 (3): total 5.
    const m = [
      [1, 2],
      [3, 100],
    ];
    const assign = hungarian(m);
    expect(costOf(m, assign)).toBe(5);
  });

  test("assigns every row uniquely in a square matrix", () => {
    const m = [
      [4, 1, 3],
      [2, 0, 5],
      [3, 2, 2],
    ];
    const assign = hungarian(m);
    expect(assign).toHaveLength(3);
    expect(new Set(assign).size).toBe(3);
    expect(costOf(m, assign)).toBe(5);
  });

  test("handles more columns than rows", () => {
    const m = [
      [1, 2, 3],
      [4, 5, 6],
    ];
    const assign = hungarian(m);
    expect(assign).toHaveLength(2);
    expect(new Set(assign).size).toBe(2);
  });

  test("is stable across repeated calls", () => {
    const m = [
      [4, 1, 3],
      [2, 0, 5],
      [3, 2, 2],
    ];
    expect(hungarian(m)).toEqual(hungarian(m));
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/hungarian.test.ts`
Expected: FAIL — `Failed to resolve import "./hungarian.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/hungarian.ts`:
```ts
// Hungarian (Kuhn-Munkres) min-sum assignment, O(n^3). For up to ~200 units the solve is
// sub-millisecond.
//
// The property that matters for formations: in 2D Euclidean space the min-sum assignment
// is provably non-crossing. If two assigned pairs crossed, swapping them would strictly
// decrease total cost by the triangle inequality, contradicting optimality. So this gives
// collision-safe formation transitions for free — a greedy nearest-slot approach does not
// have this property and produces criss-crossing paths.
//
// Ported from FLAI_GCS_Version/frontend/src/lib/map/hungarian.ts. The 1-indexed structure
// is the standard CP-algorithms formulation; the non-null assertions are required by
// `noUncheckedIndexedAccess` and are safe because every index is bounded by the loop
// conditions. Do not restructure this to remove them.

const INF = Number.POSITIVE_INFINITY;

/**
 * Solve a rectangular assignment problem. Returns `assignment[i] = j` meaning row `i` is
 * matched to column `j`, or `-1` if unmatched (only possible when rows > cols).
 *
 * Requires `cols >= rows`. Callers with more rows than columns must pad the matrix —
 * `assignSlotIndices` does exactly that with priced-out ghost columns.
 */
export function hungarian(cost: readonly (readonly number[])[]): number[] {
  const rows = cost.length;
  if (rows === 0) return [];
  const cols = cost[0]!.length;
  if (cols < rows) {
    throw new Error(`hungarian: cols (${cols}) must be >= rows (${rows}); transpose or pad`);
  }

  const u = new Array<number>(rows + 1).fill(0);
  const v = new Array<number>(cols + 1).fill(0);
  const p = new Array<number>(cols + 1).fill(0);
  const way = new Array<number>(cols + 1).fill(0);

  for (let i = 1; i <= rows; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(cols + 1).fill(INF);
    const used = new Array<boolean>(cols + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = INF;
      let j1 = -1;

      for (let j = 1; j <= cols; j++) {
        if (used[j]) continue;
        const cur = cost[i0 - 1]![j - 1]! - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }

      for (let j = 0; j <= cols; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }

      j0 = j1;
    } while (p[j0]! !== 0);

    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array<number>(rows).fill(-1);
  for (let j = 1; j <= cols; j++) {
    if (p[j]! > 0) assignment[p[j]! - 1] = j - 1;
  }
  return assignment;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/hungarian.test.ts`
Expected: PASS — 8 tests.

- [ ] **Step 5: Verify there are no imports**

Run: `grep -c "^import" packages/commands/src/hungarian.ts || echo "0 imports — correct"`
Expected: `0 imports — correct`.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/hungarian.ts packages/commands/src/hungarian.test.ts
git commit -m "feat(commands): port Hungarian min-sum assignment solver"
```

---

## Task 6: Slot assignment

**Files:**
- Create: `packages/commands/src/slots.ts`
- Test: `packages/commands/src/slots.test.ts`

**Ported from:** `FLAI_GCS_Version/frontend/src/lib/map/formUpTargets.ts` (lines 1–70)

- [ ] **Step 1: Write the failing test**

`packages/commands/src/slots.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { assignNearestSlots, assignSlotIndices, type PositionedUnit } from "./slots.js";
import type { LatLng } from "./types.js";

const at = (lat: number, lng: number): LatLng => ({ lat, lng });
const unit = (id: string, lat: number, lng: number): PositionedUnit => ({ id, lat, lng });

describe("assignSlotIndices", () => {
  test("returns an empty array for no units", () => {
    expect(assignSlotIndices([], [at(45, -75)])).toEqual([]);
  });

  test("returns -1 for every unit when there are no slots", () => {
    expect(assignSlotIndices([at(45, -75), at(46, -75)], [])).toEqual([-1, -1]);
  });

  test("assigns each unit to its own slot", () => {
    const units = [at(45.0, -75.0), at(45.1, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    expect(assignSlotIndices(units, slots)).toEqual([0, 1]);
  });

  test("does not cross paths — the defining property", () => {
    // Two units in a row, two slots in the same order. A greedy solver that processes
    // unit A first could send it to the far slot; min-sum never does.
    const units = [at(45.0, -75.0), at(45.0, -74.9)];
    const slots = [at(45.0, -74.9), at(45.0, -75.0)];
    expect(assignSlotIndices(units, slots)).toEqual([1, 0]);
  });

  test("leaves surplus units unassigned when slots run out", () => {
    const units = [at(45.0, -75.0), at(45.1, -75.0), at(45.2, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    const idx = assignSlotIndices(units, slots);
    expect(idx).toHaveLength(3);
    expect(idx.filter((j) => j >= 0)).toHaveLength(2);
    expect(idx.filter((j) => j === -1)).toHaveLength(1);
  });

  test("never assigns two units to the same slot", () => {
    const units = [at(45.0, -75.0), at(45.0, -75.0), at(45.0, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0), at(45.2, -75.0)];
    const idx = assignSlotIndices(units, slots);
    expect(new Set(idx).size).toBe(3);
  });
});

describe("assignNearestSlots", () => {
  test("returns one entry per unit, in input order", () => {
    const units = [unit("a", 45.0, -75.0), unit("b", 45.1, -75.0)];
    const slots = [at(45.0, -75.0), at(45.1, -75.0)];
    const out = assignNearestSlots(units, slots);
    expect(out.map((u) => u.id)).toEqual(["a", "b"]);
  });

  test("moves each unit onto its assigned slot", () => {
    const units = [unit("a", 45.0, -75.0)];
    const slots = [at(45.5, -74.5)];
    const out = assignNearestSlots(units, slots);
    expect(out[0]).toEqual({ id: "a", lat: 45.5, lng: -74.5 });
  });

  test("leaves surplus units at their current position", () => {
    const units = [unit("a", 45.0, -75.0), unit("b", 46.0, -74.0)];
    const slots = [at(45.0, -75.0)];
    const out = assignNearestSlots(units, slots);
    const b = out.find((u) => u.id === "b");
    expect(b).toEqual({ id: "b", lat: 46.0, lng: -74.0 });
  });

  test("handles the empty unit list", () => {
    expect(assignNearestSlots([], [at(45, -75)])).toEqual([]);
  });
});

describe("non-crossing guarantee", () => {
  /** Do segments p1→p2 and p3→p4 properly cross? */
  function segmentsCross(p1: LatLng, p2: LatLng, p3: LatLng, p4: LatLng): boolean {
    const side = (a: LatLng, b: LatLng, c: LatLng) =>
      (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng);
    const d1 = side(p3, p4, p1);
    const d2 = side(p3, p4, p2);
    const d3 = side(p1, p2, p3);
    const d4 = side(p1, p2, p4);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
  }

  test("assignment paths never cross, over 2000 deterministic configurations", () => {
    // A safety property, not a nicety: crossing transition paths mean two aircraft
    // trade places through the same airspace. It holds only because the cost matrix
    // uses true distance — with squared distance this same sweep yields 592 crossings.
    let crossings = 0;
    for (let t = 0; t < 2000; t++) {
      const n = 2 + (t % 8);
      const units = Array.from({ length: n }, (_, i) =>
        at(45 + ((t * 37 + i * 61) % 1000) / 100000, -75 + ((t * 17 + i * 43) % 1000) / 100000));
      const slots = Array.from({ length: n }, (_, i) =>
        at(45 + ((t * 23 + i * 71) % 1000) / 100000, -75 + ((t * 53 + i * 29) % 1000) / 100000));
      const idx = assignSlotIndices(units, slots);
      for (let a = 0; a < n; a++) {
        for (let b = a + 1; b < n; b++) {
          if (idx[a]! < 0 || idx[b]! < 0) continue;
          if (segmentsCross(units[a]!, slots[idx[a]!]!, units[b]!, slots[idx[b]!]!)) crossings++;
        }
      }
    }
    expect(crossings).toBe(0);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/slots.test.ts`
Expected: FAIL — `Failed to resolve import "./slots.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/slots.ts`:
```ts
// Assigning units to formation slots. Ported from
// FLAI_GCS_Version/frontend/src/lib/map/formUpTargets.ts.

import { hungarian } from "./hungarian.js";
import type { LatLng, UnitId } from "./types.js";

/** A unit with a known current position. */
export type PositionedUnit = { id: UnitId } & LatLng;

/**
 * Planar distance in a local equirectangular projection. Relative-only — used purely to
 * rank candidate pairings, never reported.
 *
 * MUST be true distance, never squared distance. The non-crossing guarantee below rests
 * on the triangle inequality, which holds for a metric but not for its square:
 * minimising a sum of SQUARED distances is equivalent to maximising a sum of dot
 * products, which is a different optimum and readily produces crossing assignments.
 * Measured over 2000 random configurations: squared cost produced 592 crossings, true
 * distance produced none. The `sqrt` is not optional.
 */
function planarDistance(a: LatLng, b: LatLng): number {
  const k = Math.cos((a.lat * Math.PI) / 180);
  const dy = a.lat - b.lat;
  const dx = (a.lng - b.lng) * k;
  return Math.sqrt(dy * dy + dx * dx);
}

/**
 * Min-sum assignment of units → slots. Returns `out[i] = j` meaning unit `i` takes slot
 * `j`, or `-1` when unit `i` gets no slot (only when units outnumber slots).
 *
 * Min-sum rather than greedy-nearest because in 2D Euclidean space the min-sum solution
 * is provably non-crossing: units transitioning between formations never fly through
 * each other. Greedy does not guarantee this.
 */
export function assignSlotIndices(
  units: readonly LatLng[],
  slots: readonly LatLng[],
): number[] {
  const n = units.length;
  const m = slots.length;
  if (n === 0) return [];
  if (m === 0) return new Array<number>(n).fill(-1);

  // Build the real cost matrix and track its maximum, so padding columns can be priced
  // strictly above any real pairing. The solver then only takes a pad column when it is
  // forced to — i.e. when there are more units than slots.
  let maxReal = 0;
  const real: number[][] = Array.from({ length: n }, () => new Array<number>(m).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const c = planarDistance(units[i]!, slots[j]!);
      real[i]![j] = c;
      if (c > maxReal) maxReal = c;
    }
  }

  const cols = Math.max(n, m);
  const pad = maxReal + 1e9;
  const cost: number[][] = Array.from({ length: n }, (_, i) => {
    const row = new Array<number>(cols);
    for (let j = 0; j < m; j++) row[j] = real[i]![j]!;
    for (let j = m; j < cols; j++) row[j] = pad;
    return row;
  });

  return hungarian(cost).map((j) => (j >= 0 && j < m ? j : -1));
}

/**
 * Assign units to slots and return each unit's resulting position. One entry per input
 * unit, in input order. Units that get no slot keep their current position.
 */
export function assignNearestSlots(
  units: readonly PositionedUnit[],
  slots: readonly LatLng[],
): PositionedUnit[] {
  const idx = assignSlotIndices(units, slots);
  return units.map((u, i) => {
    const j = idx[i]!;
    const slot = j >= 0 ? slots[j] : undefined;
    return slot ? { id: u.id, lat: slot.lat, lng: slot.lng } : { id: u.id, lat: u.lat, lng: u.lng };
  });
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/slots.test.ts`
Expected: PASS — 11 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/slots.ts packages/commands/src/slots.test.ts
git commit -m "feat(commands): non-crossing slot assignment"
```

---

## Task 7: World model

**Files:**
- Create: `packages/commands/src/world.ts`
- Test: `packages/commands/src/world.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/commands/src/world.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { centroidOf, positionedUnits, unitsById, type Unit, type WorldState } from "./world.js";

const mkUnit = (id: string, lat: number | null, lng: number | null): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: lat != null && lng != null ? { lat, lng } : null,
  altRelM: 0,
  batteryPct: 100,
  armed: false,
  lastTelemetryAt: 1_000,
});

const world = (units: Unit[]): WorldState => ({ units, nowMs: 1_000 });

describe("unitsById", () => {
  test("selects the named units in the order requested", () => {
    const w = world([mkUnit("a", 45, -75), mkUnit("b", 46, -75), mkUnit("c", 47, -75)]);
    expect(unitsById(w, ["c", "a"]).map((u) => u.id)).toEqual(["c", "a"]);
  });

  test("throws naming the unknown id", () => {
    const w = world([mkUnit("a", 45, -75)]);
    expect(() => unitsById(w, ["a", "ghost"])).toThrowError(/unknown_unit: ghost/);
  });

  test("throws on a duplicate id in the request", () => {
    const w = world([mkUnit("a", 45, -75)]);
    expect(() => unitsById(w, ["a", "a"])).toThrowError(/duplicate_unit: a/);
  });

  test("returns an empty array for an empty request", () => {
    expect(unitsById(world([mkUnit("a", 45, -75)]), [])).toEqual([]);
  });
});

describe("positionedUnits", () => {
  test("drops units with no known position", () => {
    const units = [mkUnit("a", 45, -75), mkUnit("b", null, null)];
    expect(positionedUnits(units).map((u) => u.id)).toEqual(["a"]);
  });

  test("flattens position onto the returned shape", () => {
    expect(positionedUnits([mkUnit("a", 45, -75)])).toEqual([{ id: "a", lat: 45, lng: -75 }]);
  });
});

describe("centroidOf", () => {
  test("of one point is that point", () => {
    expect(centroidOf([{ lat: 45, lng: -75 }])).toEqual({ lat: 45, lng: -75 });
  });

  test("of a symmetric pair is the midpoint", () => {
    expect(centroidOf([{ lat: 44, lng: -76 }, { lat: 46, lng: -74 }])).toEqual({
      lat: 45,
      lng: -75,
    });
  });

  test("throws on an empty list rather than returning NaN", () => {
    expect(() => centroidOf([])).toThrowError(/empty_centroid/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/world.test.ts`
Expected: FAIL — `Failed to resolve import "./world.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/world.ts`:
```ts
// The world model: what the planner knows about units at the moment a command is
// resolved. This is a snapshot value, not a live store — callers construct it from
// whatever their source of truth is (telemetry cache on the server, the render store in
// the browser) and pass it in. That is what lets `plan()` stay pure and run identically
// on both sides.

import type { VehicleClass } from "./formationGeometry.js";
import type { LatLng, Meters, UnitId } from "./types.js";
import type { PositionedUnit } from "./slots.js";

/**
 * How a unit accepts orders.
 *
 * `waypoint` — a conventional autopilot. The platform resolves intent to coordinates.
 * `intent`   — the unit runs its own edge AI and accepts the listed verbs directly.
 *
 * Every unit today is `waypoint`. The distinction exists so that commands stay
 * intent-shaped on the wire and a future unit becomes a new branch, not a new protocol.
 */
export type UnitTier =
  | { tier: "waypoint" }
  | { tier: "intent"; verbs: readonly string[] };

export type Unit = {
  id: UnitId;
  name: string;
  vehicleClass: VehicleClass;
  tier: UnitTier;
  /** Last known position, or null if the unit has never reported one. */
  position: LatLng | null;
  /** Altitude above home in metres. */
  altRelM: Meters;
  batteryPct: number;
  armed: boolean;
  /** Epoch ms of the most recent telemetry. */
  lastTelemetryAt: number;
};

export type WorldState = {
  units: readonly Unit[];
  /** Epoch ms this snapshot represents. Injected rather than read from a clock. */
  nowMs: number;
};

/**
 * Look up units by id, preserving the caller's order.
 *
 * Throws on an unknown or duplicated id rather than silently dropping it: a command
 * naming a unit that does not exist is a bug in the caller — or a hallucinated id from
 * the model — and both need to surface loudly.
 */
export function unitsById(world: WorldState, ids: readonly UnitId[]): Unit[] {
  const index = new Map(world.units.map((u) => [u.id, u]));
  const seen = new Set<UnitId>();
  return ids.map((id) => {
    if (seen.has(id)) throw new Error(`duplicate_unit: ${id}`);
    seen.add(id);
    const unit = index.get(id);
    if (!unit) throw new Error(`unknown_unit: ${id}`);
    return unit;
  });
}

/** Narrow a unit list to those with a known position, flattened for the slot solver. */
export function positionedUnits(units: readonly Unit[]): PositionedUnit[] {
  const out: PositionedUnit[] = [];
  for (const u of units) {
    if (u.position) out.push({ id: u.id, lat: u.position.lat, lng: u.position.lng });
  }
  return out;
}

/** Arithmetic mean position. Adequate at formation scale; not a spherical centroid. */
export function centroidOf(points: readonly LatLng[]): LatLng {
  if (points.length === 0) throw new Error("empty_centroid: no points to average");
  let lat = 0;
  let lng = 0;
  for (const p of points) {
    lat += p.lat;
    lng += p.lng;
  }
  return { lat: lat / points.length, lng: lng / points.length };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/world.test.ts`
Expected: PASS — 9 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/world.ts packages/commands/src/world.test.ts
git commit -m "feat(commands): world model snapshot and unit lookup"
```

---

## Task 8: The Command vocabulary

**Files:**
- Create: `packages/commands/src/command.ts`
- Test: `packages/commands/src/command.test.ts`

**Spec:** §3.1–3.3

- [ ] **Step 1: Write the failing test**

`packages/commands/src/command.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { VERBS, isVerb, unitsOf, type Command } from "./command.js";

const sample: Record<string, Command> = {
  goto: { verb: "goto", units: ["a", "b"], at: { lat: 45, lng: -75 } },
  form_up: { verb: "form_up", units: ["a"], shape: "wedge" },
  takeoff: { verb: "takeoff", units: ["a"], alt: 20 },
  land: { verb: "land", units: ["a"] },
  halt: { verb: "halt", units: ["a"] },
  orbit: { verb: "orbit", units: ["a"], around: { lat: 45, lng: -75 }, radius: 50 },
  follow: { verb: "follow", units: ["a"], target: "b" },
  look_at: { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } },
};

describe("VERBS", () => {
  test("has exactly the eight verbs in the spec", () => {
    expect([...VERBS].sort()).toEqual(
      ["follow", "form_up", "goto", "halt", "land", "look_at", "orbit", "takeoff"],
    );
  });

  test("every verb has a sample command in this test file", () => {
    for (const v of VERBS) expect(sample[v]).toBeDefined();
  });
});

describe("isVerb", () => {
  test("accepts every catalogued verb", () => {
    for (const v of VERBS) expect(isVerb(v)).toBe(true);
  });

  test("rejects anything else", () => {
    expect(isVerb("fly")).toBe(false);
    expect(isVerb("")).toBe(false);
    expect(isVerb("GOTO")).toBe(false);
  });
});

describe("unitsOf", () => {
  test("returns the units of any command", () => {
    for (const v of VERBS) expect(unitsOf(sample[v]!)).toEqual(expect.arrayContaining(["a"]));
  });

  test("does not include a follow target in the unit list", () => {
    // The target is the thing being followed, not a unit receiving the order.
    expect(unitsOf(sample.follow!)).toEqual(["a"]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/command.test.ts`
Expected: FAIL — `Failed to resolve import "./command.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/command.ts`:
```ts
// The command vocabulary — scdrone's orchestration protocol.
//
// Three rules govern this type, and they are the reason the system has exactly one
// execution path:
//
//   1. Every command names its units explicitly. There is no ambient "current
//      selection", so a mouse gesture and an LLM tool call are indistinguishable to
//      everything downstream.
//   2. Commands carry symbols, never computed geometry. `form_up` carries a shape name;
//      the planner computes slots. A model cannot emit a slot coordinate because no
//      field accepts one.
//   3. Derived values are not parameters. Bearing comes from centroid→target; spacing
//      comes from vehicle class. Every parameter removed is a hallucination surface
//      removed.

import type { FormationId } from "./formations.js";
import type { AgentId, LatLng, Meters, OrderId, UnitId } from "./types.js";

export const VERBS = [
  "goto",
  "form_up",
  "takeoff",
  "land",
  "halt",
  "orbit",
  "follow",
  "look_at",
] as const;

export type Verb = (typeof VERBS)[number];

const VERB_SET = new Set<string>(VERBS);

export function isVerb(s: string): s is Verb {
  return VERB_SET.has(s);
}

export type Command =
  /** Fly to a point, preserving current relative arrangement. */
  | { verb: "goto"; units: readonly UnitId[]; at: LatLng; alt?: Meters }
  /** Snap into a formation — at `at` if given, otherwise in place at the centroid. */
  | { verb: "form_up"; units: readonly UnitId[]; shape: FormationId; at?: LatLng }
  | { verb: "takeoff"; units: readonly UnitId[]; alt: Meters }
  | { verb: "land"; units: readonly UnitId[] }
  /** Stop and hold current position. */
  | { verb: "halt"; units: readonly UnitId[] }
  | { verb: "orbit"; units: readonly UnitId[]; around: LatLng; radius: Meters }
  /** Maintain station relative to another unit. */
  | { verb: "follow"; units: readonly UnitId[]; target: UnitId }
  /** Point sensors at a location without moving. */
  | { verb: "look_at"; units: readonly UnitId[]; at: LatLng };

/** Who issued an order. Drives ownership display on the map. */
export type Issuer = { kind: "pilot" } | { kind: "agent"; agentId: AgentId };

export type Order = {
  id: OrderId;
  command: Command;
  issuedBy: Issuer;
  /** Epoch ms. Injected by the caller — nothing in this package reads a clock. */
  issuedAt: number;
};

/** Where a single unit is being sent, and how. The planner's output. */
export type UnitTarget = {
  unitId: UnitId;
  /** Destination, or null for commands that do not move the unit (halt, look_at). */
  at: LatLng | null;
  /** Altitude above home, or null to leave unchanged. */
  altRelM: Meters | null;
  /** Heading the unit should hold on arrival, or null for travel-direction. */
  facingDeg: number | null;
};

/** The units an order applies to. Never includes a `follow` target. */
export function unitsOf(command: Command): readonly UnitId[] {
  return command.units;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/command.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/command.ts packages/commands/src/command.test.ts
git commit -m "feat(commands): the eight-verb command vocabulary"
```

---

## Task 9: `plan()` — the pure executor half

**Files:**
- Create: `packages/commands/src/plan.ts`
- Test: `packages/commands/src/plan.test.ts`

**Spec:** §3.4

- [ ] **Step 1: Write the failing test**

`packages/commands/src/plan.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { distanceMeters, getBearing } from "./geodesy.js";
import { DEFAULT_SPACING_M, VEHICLE_MIN_SPACING_M } from "./formationGeometry.js";
import { plan } from "./plan.js";
import type { Command } from "./command.js";
import type { Unit, WorldState } from "./world.js";

const mkUnit = (id: string, lat: number | null, lng: number | null): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: lat != null && lng != null ? { lat, lng } : null,
  altRelM: 10,
  batteryPct: 90,
  armed: true,
  lastTelemetryAt: 1_000,
});

/** Three units in a tight cluster near Ottawa. */
const world: WorldState = {
  units: [
    mkUnit("a", 45.4215, -75.6972),
    mkUnit("b", 45.4216, -75.6972),
    mkUnit("c", 45.4217, -75.6972),
  ],
  nowMs: 1_000,
};

const DEST = { lat: 45.5, lng: -75.6 };

describe("goto", () => {
  test("emits one target per unit, in command order", () => {
    const cmd: Command = { verb: "goto", units: ["a", "b", "c"], at: DEST };
    expect(plan(cmd, world).map((t) => t.unitId)).toEqual(["a", "b", "c"]);
  });

  test("preserves relative arrangement by translating the centroid", () => {
    const cmd: Command = { verb: "goto", units: ["a", "b", "c"], at: DEST };
    const targets = plan(cmd, world);
    // The spread between units must survive the move.
    const before = distanceMeters(45.4215, -75.6972, 45.4217, -75.6972);
    const after = distanceMeters(
      targets[0]!.at!.lat, targets[0]!.at!.lng,
      targets[2]!.at!.lat, targets[2]!.at!.lng,
    );
    expect(after).toBeCloseTo(before, 1);
  });

  test("lands the group centroid on the destination", () => {
    const targets = plan({ verb: "goto", units: ["a", "b", "c"], at: DEST }, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    const meanLng = targets.reduce((s, t) => s + t.at!.lng, 0) / 3;
    expect(distanceMeters(meanLat, meanLng, DEST.lat, DEST.lng)).toBeLessThan(1);
  });

  test("passes altitude through when given", () => {
    const targets = plan({ verb: "goto", units: ["a"], at: DEST, alt: 45 }, world);
    expect(targets[0]!.altRelM).toBe(45);
  });

  test("leaves altitude null when not given", () => {
    const targets = plan({ verb: "goto", units: ["a"], at: DEST }, world);
    expect(targets[0]!.altRelM).toBeNull();
  });

  test("throws when a unit has no known position", () => {
    const w: WorldState = { units: [mkUnit("ghost", null, null)], nowMs: 1_000 };
    expect(() => plan({ verb: "goto", units: ["ghost"], at: DEST }, w)).toThrowError(
      /no_position: ghost/,
    );
  });
});

describe("form_up", () => {
  test("with `at` centres the formation on that point", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "sweep", at: DEST };
    const targets = plan(cmd, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    const meanLng = targets.reduce((s, t) => s + t.at!.lng, 0) / 3;
    expect(distanceMeters(meanLat, meanLng, DEST.lat, DEST.lng)).toBeLessThan(1);
  });

  test("without `at` forms up in place at the current centroid", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "sweep" };
    const targets = plan(cmd, world);
    const meanLat = targets.reduce((s, t) => s + t.at!.lat, 0) / 3;
    expect(meanLat).toBeCloseTo(45.4216, 3);
  });

  test("derives bearing from centroid to destination, not from a parameter", () => {
    // Destination is north-east of the cluster, so a column must trail south-west.
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "column", at: DEST };
    const targets = plan(cmd, world);
    const lead = targets.find((t) => t.unitId === "c")!; // northernmost unit leads
    const expectedBearing = getBearing(45.4216, -75.6972, DEST.lat, DEST.lng);
    expect(lead.facingDeg).toBeCloseTo(expectedBearing, 0);
  });

  test("faces north when forming up in place with no travel direction", () => {
    const targets = plan({ verb: "form_up", units: ["a", "b"], shape: "column" }, world);
    expect(targets[0]!.facingDeg).toBe(0);
  });

  test("assigns distinct slots to every unit", () => {
    const targets = plan(
      { verb: "form_up", units: ["a", "b", "c"], shape: "square", at: DEST },
      world,
    );
    const keys = targets.map((t) => `${t.at!.lat.toFixed(7)},${t.at!.lng.toFixed(7)}`);
    expect(new Set(keys).size).toBe(3);
  });

  test("uses the vehicle spacing floor for fixed-wing", () => {
    const fw: WorldState = {
      units: [
        { ...mkUnit("f1", 45.4215, -75.6972), vehicleClass: "fixed_wing" },
        { ...mkUnit("f2", 45.4216, -75.6972), vehicleClass: "fixed_wing" },
      ],
      nowMs: 1_000,
    };
    const targets = plan({ verb: "form_up", units: ["f1", "f2"], shape: "column", at: DEST }, fw);
    const gap = distanceMeters(
      targets[0]!.at!.lat, targets[0]!.at!.lng,
      targets[1]!.at!.lat, targets[1]!.at!.lng,
    );
    // Intent: fixed-wing is raised from the 20 m multicopter default to its 50 m floor.
    // Asserted with tolerance rather than an exact `>= 50` boundary — the realized
    // straight-line gap lands ~1 nanometre under nominal due to floating-point rounding
    // in the chained trigonometry. Tolerance here is 0.5 micrometres: three orders of
    // magnitude above the noise, and eleven below the 30 m difference being detected.
    expect(gap).toBeCloseTo(VEHICLE_MIN_SPACING_M.fixed_wing, 6);
    // And prove the floor actually applied rather than the default.
    expect(gap).toBeGreaterThan(DEFAULT_SPACING_M);
  });
});

describe("takeoff", () => {
  test("holds position and sets altitude", () => {
    const targets = plan({ verb: "takeoff", units: ["a"], alt: 30 }, world);
    expect(targets[0]!.altRelM).toBe(30);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
  });
});

describe("land and halt", () => {
  test("land targets ground level at the current position", () => {
    const targets = plan({ verb: "land", units: ["a"] }, world);
    expect(targets[0]!.altRelM).toBe(0);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
  });

  test("halt holds position and leaves altitude alone", () => {
    const targets = plan({ verb: "halt", units: ["a"] }, world);
    expect(targets[0]!.at).toEqual({ lat: 45.4215, lng: -75.6972 });
    expect(targets[0]!.altRelM).toBeNull();
  });
});

describe("orbit", () => {
  test("distributes units evenly around the circle at the given radius", () => {
    const cmd: Command = {
      verb: "orbit",
      units: ["a", "b", "c"],
      around: DEST,
      radius: 100,
    };
    const targets = plan(cmd, world);
    for (const t of targets) {
      expect(distanceMeters(DEST.lat, DEST.lng, t.at!.lat, t.at!.lng)).toBeCloseTo(100, 0);
    }
    const bearings = targets
      .map((t) => getBearing(DEST.lat, DEST.lng, t.at!.lat, t.at!.lng))
      .sort((x, y) => x - y);
    expect(bearings[1]! - bearings[0]!).toBeCloseTo(120, 0);
  });

  test("faces each unit inward toward the orbit centre", () => {
    const targets = plan(
      { verb: "orbit", units: ["a"], around: DEST, radius: 100 },
      world,
    );
    const inward = getBearing(targets[0]!.at!.lat, targets[0]!.at!.lng, DEST.lat, DEST.lng);
    expect(targets[0]!.facingDeg).toBeCloseTo(inward, 0);
  });
});

describe("follow", () => {
  test("targets the followed unit's position", () => {
    const targets = plan({ verb: "follow", units: ["a"], target: "c" }, world);
    expect(targets[0]!.at).toEqual({ lat: 45.4217, lng: -75.6972 });
  });

  test("throws when the target is also a follower", () => {
    expect(() => plan({ verb: "follow", units: ["a", "c"], target: "c" }, world)).toThrowError(
      /self_follow: c/,
    );
  });

  test("throws when the target has no known position", () => {
    const w: WorldState = {
      units: [mkUnit("a", 45, -75), mkUnit("ghost", null, null)],
      nowMs: 1_000,
    };
    expect(() => plan({ verb: "follow", units: ["a"], target: "ghost" }, w)).toThrowError(
      /no_position: ghost/,
    );
  });
});

describe("look_at", () => {
  test("does not move the unit but sets facing toward the point", () => {
    const targets = plan({ verb: "look_at", units: ["a"], at: DEST }, world);
    expect(targets[0]!.at).toBeNull();
    const expected = getBearing(45.4215, -75.6972, DEST.lat, DEST.lng);
    expect(targets[0]!.facingDeg).toBeCloseTo(expected, 1);
  });
});

describe("purity", () => {
  test("does not mutate the world it is given", () => {
    const snapshot = JSON.stringify(world);
    plan({ verb: "form_up", units: ["a", "b", "c"], shape: "wedge", at: DEST }, world);
    expect(JSON.stringify(world)).toBe(snapshot);
  });

  test("is deterministic across repeated calls", () => {
    const cmd: Command = { verb: "form_up", units: ["a", "b", "c"], shape: "scattered", at: DEST };
    expect(plan(cmd, world)).toEqual(plan(cmd, world));
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/plan.test.ts`
Expected: FAIL — `Failed to resolve import "./plan.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/plan.ts`:
```ts
// plan() — resolve a Command into per-unit targets.
//
// This is the pure half of execution. It reads a world snapshot and returns where every
// unit should go; it performs no I/O, reads no clock, and generates no randomness. Two
// consequences the whole architecture leans on:
//
//   * It is the entire testable surface for formation correctness.
//   * The browser can call it to draw a ghost preview of exactly where units will land,
//     using the identical code the server will use to dispatch.

import type { Command, UnitTarget } from "./command.js";
import { clampSpacingForVehicle, DEFAULT_SPACING_M, getFormationPositions } from "./formationGeometry.js";
import { getBearing, movePoint } from "./geodesy.js";
import { assignNearestSlots } from "./slots.js";
import type { LatLng } from "./types.js";
import { centroidOf, unitsById, type Unit, type WorldState } from "./world.js";

/** A unit's position, or a thrown error naming it. Commands cannot act on a unit we cannot locate. */
function requirePosition(unit: Unit): LatLng {
  if (!unit.position) throw new Error(`no_position: ${unit.id}`);
  return unit.position;
}

/** The tightest spacing legal for every vehicle class present in the group. */
function spacingFor(units: readonly Unit[]): number {
  let spacing = DEFAULT_SPACING_M;
  for (const u of units) spacing = clampSpacingForVehicle(spacing, u.vehicleClass);
  return spacing;
}

/** A target that holds station where the unit already is. */
const hold = (unit: Unit, altRelM: number | null): UnitTarget => ({
  unitId: unit.id,
  at: requirePosition(unit),
  altRelM,
  facingDeg: null,
});

export function plan(command: Command, world: WorldState): UnitTarget[] {
  const units = unitsById(world, command.units);
  if (units.length === 0) return [];

  switch (command.verb) {
    case "goto": {
      // Translate the whole group by the centroid→destination delta, preserving the
      // arrangement the operator can already see on screen. Rearranging on a plain move
      // is surprising; form_up is the verb that rearranges.
      const positions = units.map(requirePosition);
      const from = centroidOf(positions);
      const dLat = command.at.lat - from.lat;
      const dLng = command.at.lng - from.lng;
      const facing = getBearing(from.lat, from.lng, command.at.lat, command.at.lng);
      return units.map((u, i) => ({
        unitId: u.id,
        at: { lat: positions[i]!.lat + dLat, lng: positions[i]!.lng + dLng },
        altRelM: command.alt ?? null,
        facingDeg: facing,
      }));
    }

    case "form_up": {
      const positioned = units.map((u) => {
        const p = requirePosition(u);
        return { id: u.id, lat: p.lat, lng: p.lng };
      });
      const from = centroidOf(positioned.map((p) => ({ lat: p.lat, lng: p.lng })));
      const center = command.at ?? from;
      // Bearing is derived, never supplied: the formation faces the way it is travelling,
      // or north when forming up in place.
      const facing = command.at ? getBearing(from.lat, from.lng, command.at.lat, command.at.lng) : 0;
      const slots = getFormationPositions(
        center.lat,
        center.lng,
        command.shape,
        units.length,
        facing,
        spacingFor(units),
        // Seeded from the unit count so "scattered" is stable for a given group size
        // without reading a clock or a random source.
        units.length,
      ).map(([lat, lng]) => ({ lat, lng }));
      const assigned = assignNearestSlots(positioned, slots);
      const byId = new Map(assigned.map((a) => [a.id, a]));
      return units.map((u) => {
        const a = byId.get(u.id)!;
        return { unitId: u.id, at: { lat: a.lat, lng: a.lng }, altRelM: null, facingDeg: facing };
      });
    }

    case "takeoff":
      return units.map((u) => hold(u, command.alt));

    case "land":
      return units.map((u) => hold(u, 0));

    case "halt":
      return units.map((u) => hold(u, null));

    case "orbit": {
      // Spread units evenly around the ring so they do not stack on one bearing.
      const step = 360 / units.length;
      return units.map((u, i) => {
        const bearing = i * step;
        const [lat, lng] = movePoint(command.around.lat, command.around.lng, bearing, command.radius);
        return {
          unitId: u.id,
          at: { lat, lng },
          altRelM: null,
          // Sensors point at whatever is being orbited.
          facingDeg: getBearing(lat, lng, command.around.lat, command.around.lng),
        };
      });
    }

    case "follow": {
      if (command.units.includes(command.target)) {
        throw new Error(`self_follow: ${command.target} cannot follow itself`);
      }
      const [target] = unitsById(world, [command.target]);
      const at = requirePosition(target!);
      return units.map((u) => ({ unitId: u.id, at, altRelM: null, facingDeg: null }));
    }

    case "look_at": {
      // Pure sensor command: `at: null` means "do not move".
      return units.map((u) => {
        const p = requirePosition(u);
        return {
          unitId: u.id,
          at: null,
          altRelM: null,
          facingDeg: getBearing(p.lat, p.lng, command.at.lat, command.at.lng),
        };
      });
    }
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/plan.test.ts`
Expected: PASS — 23 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/plan.ts packages/commands/src/plan.test.ts
git commit -m "feat(commands): pure plan() resolver for all eight verbs"
```

---

## Task 10: Policy envelope

**Files:**
- Create: `packages/commands/src/envelope.ts`
- Test: `packages/commands/src/envelope.test.ts`

**Spec:** §4.3. **Ported concepts from:** `FLAI_GCS_Version/frontend/src/lib/swarmSafety.ts`

- [ ] **Step 1: Write the failing test**

`packages/commands/src/envelope.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { DEFAULT_ENVELOPE, check, type Envelope } from "./envelope.js";
import { plan } from "./plan.js";
import type { Order } from "./command.js";
import type { Unit, WorldState } from "./world.js";

const mkUnit = (id: string, lat: number, lng: number, batteryPct = 90): Unit => ({
  id,
  name: id.toUpperCase(),
  vehicleClass: "multicopter",
  tier: { tier: "waypoint" },
  position: { lat, lng },
  altRelM: 10,
  batteryPct,
  armed: true,
  lastTelemetryAt: 1_000,
});

const world: WorldState = {
  units: [mkUnit("a", 45.4215, -75.6972), mkUnit("b", 45.4216, -75.6972)],
  nowMs: 1_000,
};

const HOME = { lat: 45.4215, lng: -75.6972 };

const env: Envelope = {
  ...DEFAULT_ENVELOPE,
  home: HOME,
  geofenceRadiusM: 2_000,
  altCeilingM: 120,
  altFloorM: 0,
  minSpacingM: 5,
  batteryReservePct: 20,
  maxUnitsPerAgent: 8,
};

const order = (o: Partial<Order> & Pick<Order, "command">): Order => ({
  id: "o1",
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
  ...o,
});

describe("check — passing orders", () => {
  test("a normal move inside every limit passes", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.425, lng: -75.697 }, alt: 50 } });
    expect(check(o, env, world).kind).toBe("pass");
  });

  test("reports no violations on a passing order", () => {
    const o = order({ command: { verb: "halt", units: ["a"] } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") expect(verdict.targets).toHaveLength(1);
  });
});

describe("check — altitude", () => {
  test("rejects a commanded altitude above the ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 150 } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("alt_ceiling");
      expect(verdict.violations[0]!.message).toMatch(/150.*120/);
    }
  });

  test("rejects a commanded altitude below the floor", () => {
    const e = { ...env, altFloorM: 5 };
    const o = order({ command: { verb: "land", units: ["a"] } });
    const verdict = check(o, e, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") expect(verdict.violations[0]!.rule).toBe("alt_floor");
  });

  test("accepts an altitude exactly at the ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 120 } });
    expect(check(o, env, world).kind).toBe("pass");
  });
});

describe("check — geofence", () => {
  test("rejects a destination outside the fence", () => {
    // ~0.5 degrees of latitude is ~55 km, far outside a 2 km fence.
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.95, lng: -75.6972 } } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") expect(verdict.violations[0]!.rule).toBe("geofence");
  });

  test("accepts a destination inside the fence", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.43, lng: -75.6972 } } });
    expect(check(o, env, world).kind).toBe("pass");
  });
});

describe("check — spacing", () => {
  test("rejects a formation that packs units below the floor", () => {
    const e = { ...env, minSpacingM: 50 };
    const o = order({
      command: { verb: "form_up", units: ["a", "b"], shape: "column", at: HOME },
    });
    const verdict = check(o, e, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("min_spacing");
      expect(verdict.violations[0]!.message).toMatch(/a.*b/);
    }
  });

  test("accepts a formation spaced above the floor", () => {
    const o = order({
      command: { verb: "form_up", units: ["a", "b"], shape: "column", at: HOME },
    });
    expect(check(o, env, world).kind).toBe("pass");
  });

  test("ignores spacing for commands that do not move units", () => {
    const e = { ...env, minSpacingM: 5_000 };
    const o = order({ command: { verb: "look_at", units: ["a", "b"], at: HOME } });
    expect(check(o, e, world).kind).toBe("pass");
  });
});

describe("check — battery", () => {
  test("queues for approval when a unit is below reserve", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 15)], nowMs: 1_000 };
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 45.43, lng: -75.6972 } } });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("exceeds-authority");
    if (verdict.kind === "exceeds-authority") {
      expect(verdict.reasons[0]!.rule).toBe("battery_reserve");
    }
  });

  test("allows a below-reserve unit to land", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 5)], nowMs: 1_000 };
    const o = order({ command: { verb: "land", units: ["a"] } });
    expect(check(o, env, w).kind).toBe("pass");
  });

  test("allows a below-reserve unit to halt", () => {
    const w: WorldState = { units: [mkUnit("a", 45.4215, -75.6972, 5)], nowMs: 1_000 };
    expect(check(order({ command: { verb: "halt", units: ["a"] } }), env, w).kind).toBe("pass");
  });
});

describe("check — agent authority", () => {
  test("queues an agent order that exceeds the unit cap", () => {
    const many = Array.from({ length: 9 }, (_, i) => mkUnit(`u${i}`, 45.4215 + i * 0.0001, -75.6972));
    const w: WorldState = { units: many, nowMs: 1_000 };
    const o = order({
      command: { verb: "halt", units: many.map((u) => u.id) },
      issuedBy: { kind: "agent", agentId: "ag1" },
    });
    const verdict = check(o, env, w);
    expect(verdict.kind).toBe("exceeds-authority");
    if (verdict.kind === "exceeds-authority") expect(verdict.reasons[0]!.rule).toBe("max_units");
  });

  test("does not apply the unit cap to pilot orders", () => {
    const many = Array.from({ length: 9 }, (_, i) => mkUnit(`u${i}`, 45.4215 + i * 0.0001, -75.6972));
    const w: WorldState = { units: many, nowMs: 1_000 };
    const o = order({ command: { verb: "halt", units: many.map((u) => u.id) } });
    expect(check(o, env, w).kind).toBe("pass");
  });
});

describe("check — hard limits bind the pilot too", () => {
  test("a pilot cannot exceed the altitude ceiling", () => {
    const o = order({ command: { verb: "takeoff", units: ["a"], alt: 500 } });
    expect(check(o, env, world).kind).toBe("violate");
  });

  test("a pilot cannot breach the geofence", () => {
    const o = order({ command: { verb: "goto", units: ["a"], at: { lat: 46.5, lng: -75.6972 } } });
    expect(check(o, env, world).kind).toBe("violate");
  });
});

describe("check — unplannable orders", () => {
  test("surfaces a planner error as a violation rather than throwing", () => {
    const o = order({ command: { verb: "goto", units: ["nope"], at: HOME } });
    const verdict = check(o, env, world);
    expect(verdict.kind).toBe("violate");
    if (verdict.kind === "violate") {
      expect(verdict.violations[0]!.rule).toBe("unplannable");
      expect(verdict.violations[0]!.message).toMatch(/unknown_unit: nope/);
    }
  });
});

describe("purity", () => {
  test("check does not mutate the world", () => {
    const snapshot = JSON.stringify(world);
    check(order({ command: { verb: "halt", units: ["a"] } }), env, world);
    expect(JSON.stringify(world)).toBe(snapshot);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/envelope.test.ts`
Expected: FAIL — `Failed to resolve import "./envelope.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/envelope.ts`:
```ts
// The policy envelope: the code that decides whether an order may be dispatched.
//
// This is deliberately code and not prompt text. A hallucinating model can propose an
// order that flies a unit through the ceiling; it cannot make one pass this function.
// Every order goes through here regardless of who issued it — pilot orders skip the
// approval queue but still hit hard limits.
//
// Concepts ported from FLAI_GCS_Version/frontend/src/lib/swarmSafety.ts.

import type { Command, Order, UnitTarget } from "./command.js";
import { distanceMeters } from "./geodesy.js";
import { plan } from "./plan.js";
import type { LatLng, Meters } from "./types.js";
import { unitsById, type WorldState } from "./world.js";

export type Envelope = {
  /** Reference point for the geofence — usually the launch site. */
  home: LatLng;
  geofenceRadiusM: Meters;
  altCeilingM: Meters;
  altFloorM: Meters;
  minSpacingM: Meters;
  batteryReservePct: number;
  /** Cap on how many units one agent may command in a single order. Pilots are exempt. */
  maxUnitsPerAgent: number;
};

/**
 * Conservative civilian defaults. 120 m is the common small-UAS ceiling; 5 m spacing is
 * a working floor for multicopters given GPS noise and rotor wash.
 */
export const DEFAULT_ENVELOPE: Omit<Envelope, "home"> = {
  geofenceRadiusM: 1_000,
  altCeilingM: 120,
  altFloorM: 0,
  minSpacingM: 5,
  batteryReservePct: 20,
  maxUnitsPerAgent: 12,
};

export type Rule =
  | "alt_ceiling"
  | "alt_floor"
  | "geofence"
  | "min_spacing"
  | "battery_reserve"
  | "max_units"
  | "unplannable";

export type Violation = { rule: Rule; message: string };

export type Verdict =
  /** Dispatch it. Carries the resolved targets so the caller need not re-plan. */
  | { kind: "pass"; targets: UnitTarget[] }
  /** Refuse it. The message is written to be fed back to an agent as tool output. */
  | { kind: "violate"; violations: Violation[] }
  /** Legal but beyond delegated authority — queue for operator approval. */
  | { kind: "exceeds-authority"; reasons: Violation[]; targets: UnitTarget[] };

/** Float slack so a formation generated exactly at the floor is not falsely refused. */
const SPACING_SLACK_M = 0.01;

/** Commands a unit must always be allowed to execute, whatever its battery state. */
const RECOVERY_VERBS = new Set<Command["verb"]>(["land", "halt"]);

export function check(order: Order, envelope: Envelope, world: WorldState): Verdict {
  const { command } = order;

  let targets: UnitTarget[];
  try {
    targets = plan(command, world);
  } catch (err) {
    // A command that cannot be planned — unknown unit, missing position — is refused
    // here rather than thrown, so an agent receives it as correctable tool output.
    return {
      kind: "violate",
      violations: [{ rule: "unplannable", message: String(err instanceof Error ? err.message : err) }],
    };
  }

  const violations: Violation[] = [];

  // --- Hard limits: bind everyone, including the pilot. ---

  for (const t of targets) {
    if (t.altRelM != null && t.altRelM > envelope.altCeilingM) {
      violations.push({
        rule: "alt_ceiling",
        message: `alt_ceiling: ${t.unitId} commanded to ${t.altRelM} m, ceiling is ${envelope.altCeilingM} m`,
      });
    }
    if (t.altRelM != null && t.altRelM < envelope.altFloorM) {
      violations.push({
        rule: "alt_floor",
        message: `alt_floor: ${t.unitId} commanded to ${t.altRelM} m, floor is ${envelope.altFloorM} m`,
      });
    }
    if (t.at) {
      const d = distanceMeters(envelope.home.lat, envelope.home.lng, t.at.lat, t.at.lng);
      if (d > envelope.geofenceRadiusM) {
        violations.push({
          rule: "geofence",
          message: `geofence: ${t.unitId} destination is ${d.toFixed(0)} m from home, limit is ${envelope.geofenceRadiusM} m`,
        });
      }
    }
  }

  // Spacing only constrains commands that actually place units somewhere.
  const placed = targets.filter((t) => t.at != null);
  const threshold = envelope.minSpacingM - SPACING_SLACK_M;
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]!;
      const b = placed[j]!;
      const d = distanceMeters(a.at!.lat, a.at!.lng, b.at!.lat, b.at!.lng);
      if (d < threshold) {
        violations.push({
          rule: "min_spacing",
          message: `min_spacing: ${a.unitId}↔${b.unitId} would be ${d.toFixed(1)} m apart, floor is ${envelope.minSpacingM} m`,
        });
      }
    }
  }

  if (violations.length > 0) return { kind: "violate", violations };

  // --- Authority limits: legal, but need a human to say yes. ---

  const reasons: Violation[] = [];

  if (!RECOVERY_VERBS.has(command.verb)) {
    for (const unit of unitsById(world, command.units)) {
      if (unit.batteryPct < envelope.batteryReservePct) {
        reasons.push({
          rule: "battery_reserve",
          message: `battery_reserve: ${unit.id} at ${unit.batteryPct}%, reserve is ${envelope.batteryReservePct}%`,
        });
      }
    }
  }

  if (order.issuedBy.kind === "agent" && command.units.length > envelope.maxUnitsPerAgent) {
    reasons.push({
      rule: "max_units",
      message: `max_units: agent ${order.issuedBy.agentId} commanded ${command.units.length} units, cap is ${envelope.maxUnitsPerAgent}`,
    });
  }

  if (reasons.length > 0) return { kind: "exceeds-authority", reasons, targets };

  return { kind: "pass", targets };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/envelope.test.ts`
Expected: PASS — 19 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/envelope.ts packages/commands/src/envelope.test.ts
git commit -m "feat(commands): policy envelope with hard limits and authority gate"
```

---

## Task 11: Deconfliction

**Files:**
- Create: `packages/commands/src/deconflict.ts`
- Test: `packages/commands/src/deconflict.test.ts`

**Spec:** §4.4

- [ ] **Step 1: Write the failing test**

`packages/commands/src/deconflict.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { deconflict, type Claim } from "./deconflict.js";

const claim = (
  unitId: string,
  owner: Claim["owner"],
  lat: number,
  lng: number,
  altRelM: number | null = 30,
): Claim => ({ unitId, owner, at: { lat, lng }, altRelM });

describe("ownership arbitration", () => {
  test("reports nothing when no unit is claimed twice", () => {
    const claims = [claim("a", { kind: "pilot" }, 45.0, -75.0), claim("b", { kind: "agent", agentId: "g1" }, 45.1, -75.0)];
    expect(deconflict(claims, 5).filter((c) => c.kind === "contested_unit")).toEqual([]);
  });

  test("flags a unit claimed by two agents", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "agent", agentId: "g2" }, 45.1, -75.0),
    ];
    const conflicts = deconflict(claims, 5);
    const contested = conflicts.find((c) => c.kind === "contested_unit");
    expect(contested).toBeDefined();
    expect(contested!.message).toMatch(/a.*g1.*g2/);
  });

  test("does not flag a pilot overriding an agent — the pilot always wins", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "pilot" }, 45.1, -75.0),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "contested_unit")).toEqual([]);
  });
});

describe("spacing conflicts", () => {
  test("flags two units routed within the spacing floor at the same altitude", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "agent", agentId: "g1" }, 45.0, -75.0, 30),
    ];
    const conflicts = deconflict(claims, 5);
    const spacing = conflicts.find((c) => c.kind === "spacing");
    expect(spacing).toBeDefined();
    expect(spacing!.message).toMatch(/a.*b/);
  });

  test("does not flag units separated vertically", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "agent", agentId: "g1" }, 45.0, -75.0, 60),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toEqual([]);
  });

  test("does not flag units separated horizontally", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, 30),
      claim("b", { kind: "pilot" }, 45.001, -75.0, 30),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toEqual([]);
  });

  test("treats an unknown altitude as co-altitude — conservative", () => {
    const claims = [
      claim("a", { kind: "pilot" }, 45.0, -75.0, null),
      claim("b", { kind: "pilot" }, 45.0, -75.0, 30),
    ];
    expect(deconflict(claims, 5).filter((c) => c.kind === "spacing")).toHaveLength(1);
  });

  test("never compares a unit against itself", () => {
    const claims = [claim("a", { kind: "pilot" }, 45.0, -75.0, 30)];
    expect(deconflict(claims, 5)).toEqual([]);
  });
});

describe("determinism", () => {
  test("produces the same conflicts in the same order across calls", () => {
    const claims = [
      claim("a", { kind: "agent", agentId: "g1" }, 45.0, -75.0),
      claim("a", { kind: "agent", agentId: "g2" }, 45.0, -75.0),
      claim("b", { kind: "pilot" }, 45.0, -75.0),
    ];
    expect(deconflict(claims, 5)).toEqual(deconflict(claims, 5));
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/deconflict.test.ts`
Expected: FAIL — `Failed to resolve import "./deconflict.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/deconflict.ts`:
```ts
// Deconfliction — the platform's reason to exist.
//
// A unit with onboard intelligence still sees only its own situation. Noticing that two
// agents have both claimed unit 7, or that two independently-planned routes converge on
// the same airspace, is inherently central work that no amount of edge AI removes.
//
// v1 scope: unit-ownership arbitration and co-altitude spacing. Pure function over
// claims; no I/O, no clock.

import type { Issuer } from "./command.js";
import { distanceMeters } from "./geodesy.js";
import type { LatLng, Meters, UnitId } from "./types.js";

/** One party's intent to place one unit somewhere. */
export type Claim = {
  unitId: UnitId;
  owner: Issuer;
  at: LatLng;
  /** Altitude above home, or null when unknown. */
  altRelM: Meters | null;
};

export type Conflict =
  | { kind: "contested_unit"; unitId: UnitId; message: string }
  | { kind: "spacing"; unitIds: [UnitId, UnitId]; distanceM: number; message: string };

/**
 * Vertical separation that counts as deconflicted. Below this, two units at the same
 * ground position are treated as occupying the same airspace.
 */
const ALT_SEPARATION_M = 15;

const ownerLabel = (o: Issuer): string => (o.kind === "pilot" ? "pilot" : o.agentId);

export function deconflict(claims: readonly Claim[], minSpacingM: Meters): Conflict[] {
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

  // --- Spacing: distinct units routed into the same airspace. ---
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i]!;
      const b = claims[j]!;
      if (a.unitId === b.unitId) continue;

      // A null altitude is treated as co-altitude: an unknown vertical position must
      // not be allowed to silently clear a horizontal conflict.
      const verticallyClear =
        a.altRelM != null && b.altRelM != null && Math.abs(a.altRelM - b.altRelM) >= ALT_SEPARATION_M;
      if (verticallyClear) continue;

      const d = distanceMeters(a.at.lat, a.at.lng, b.at.lat, b.at.lng);
      if (d < minSpacingM) {
        conflicts.push({
          kind: "spacing",
          unitIds: [a.unitId, b.unitId],
          distanceM: d,
          message: `spacing: ${a.unitId} and ${b.unitId} routed ${d.toFixed(1)} m apart, floor is ${minSpacingM} m`,
        });
      }
    }
  }

  return conflicts;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/deconflict.test.ts`
Expected: PASS — 9 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/deconflict.ts packages/commands/src/deconflict.test.ts
git commit -m "feat(commands): ownership and airspace deconfliction"
```

---

## Task 12: Generated LLM tool schemas

**Files:**
- Create: `packages/commands/src/tools.ts`
- Test: `packages/commands/src/tools.test.ts`

**Spec:** §3.7

- [ ] **Step 1: Write the failing test**

`packages/commands/src/tools.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { VERBS } from "./command.js";
import { FORMATION_IDS } from "./formations.js";
import { commandTools, parseToolCall } from "./tools.js";

describe("commandTools", () => {
  const tools = commandTools();

  test("emits exactly one tool per verb", () => {
    expect(tools).toHaveLength(VERBS.length);
    expect(tools.map((t) => t.function.name).sort()).toEqual([...VERBS].sort());
  });

  test("every tool requires a units array", () => {
    for (const t of tools) {
      expect(t.function.parameters.required).toContain("units");
      expect(t.function.parameters.properties.units!.type).toBe("array");
    }
  });

  test("no tool exposes bearing or spacing — both are derived, not chosen", () => {
    for (const t of tools) {
      const props = Object.keys(t.function.parameters.properties);
      expect(props).not.toContain("bearing_deg");
      expect(props).not.toContain("spacing_m");
    }
  });

  test("form_up constrains shape to the formation catalogue", () => {
    const formUp = tools.find((t) => t.function.name === "form_up")!;
    expect(formUp.function.parameters.properties.shape!.enum).toEqual([...FORMATION_IDS]);
  });

  test("every tool forbids extra properties", () => {
    for (const t of tools) {
      expect(t.function.parameters.additionalProperties).toBe(false);
    }
  });

  test("every tool has a non-empty description", () => {
    for (const t of tools) {
      expect(t.function.description.length).toBeGreaterThan(20);
    }
  });

  test("the whole schema payload stays small enough for a 4B context", () => {
    // FLAI's registry consumed ~84% of a small model's prompt. Eight tools must not.
    expect(JSON.stringify(tools).length).toBeLessThan(4_500);
  });
});

describe("parseToolCall", () => {
  test("builds a goto command", () => {
    const cmd = parseToolCall("goto", { units: ["a"], lat: 45, lng: -75 });
    expect(cmd).toEqual({ verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } });
  });

  test("carries optional altitude through", () => {
    const cmd = parseToolCall("goto", { units: ["a"], lat: 45, lng: -75, alt: 40 });
    expect(cmd).toEqual({ verb: "goto", units: ["a"], at: { lat: 45, lng: -75 }, alt: 40 });
  });

  test("normalises a formation alias", () => {
    const cmd = parseToolCall("form_up", { units: ["a"], shape: "arrowhead" });
    expect(cmd).toEqual({ verb: "form_up", units: ["a"], shape: "wedge" });
  });

  test("rejects an unknown formation", () => {
    expect(() => parseToolCall("form_up", { units: ["a"], shape: "banana" })).toThrowError(
      /unknown_formation: banana/,
    );
  });

  test("rejects an unknown verb", () => {
    expect(() => parseToolCall("explode", { units: ["a"] })).toThrowError(/unknown_verb: explode/);
  });

  test("rejects a missing units array", () => {
    expect(() => parseToolCall("halt", {})).toThrowError(/missing_units/);
  });

  test("rejects an empty units array", () => {
    expect(() => parseToolCall("halt", { units: [] })).toThrowError(/missing_units/);
  });

  test("rejects a non-string unit id", () => {
    expect(() => parseToolCall("halt", { units: [1] })).toThrowError(/missing_units/);
  });

  test("rejects goto without coordinates", () => {
    expect(() => parseToolCall("goto", { units: ["a"] })).toThrowError(/missing_coordinates/);
  });

  test("rejects a non-numeric coordinate", () => {
    expect(() => parseToolCall("goto", { units: ["a"], lat: "north", lng: -75 })).toThrowError(
      /missing_coordinates/,
    );
  });

  test("round-trips every verb the schema advertises", () => {
    const args: Record<string, Record<string, unknown>> = {
      goto: { units: ["a"], lat: 45, lng: -75 },
      form_up: { units: ["a"], shape: "wedge" },
      takeoff: { units: ["a"], alt: 20 },
      land: { units: ["a"] },
      halt: { units: ["a"] },
      orbit: { units: ["a"], lat: 45, lng: -75, radius: 50 },
      follow: { units: ["a"], target: "b" },
      look_at: { units: ["a"], lat: 45, lng: -75 },
    };
    for (const verb of VERBS) {
      expect(parseToolCall(verb, args[verb]!).verb).toBe(verb);
    }
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/tools.test.ts`
Expected: FAIL — `Failed to resolve import "./tools.js"`.

- [ ] **Step 3: Write the implementation**

`packages/commands/src/tools.ts`:
```ts
// The LLM tool surface, derived from the Command vocabulary.
//
// One tool per verb, and nothing else. Two properties follow:
//
//   * The tool surface cannot drift from the executor, because both are anchored to the
//     same union. Adding a verb without a tool, or a tool without a verb, fails a test.
//   * No tool exposes a derived value. There is no `bearing_deg` and no `spacing_m`,
//     because the planner computes both. A model cannot hallucinate a parameter that
//     does not exist.

import { isVerb, type Command, type Verb } from "./command.js";
import { FORMATION_IDS, normalizeFormationId } from "./formations.js";
import type { UnitId } from "./types.js";

type JsonSchema = {
  type: string;
  description?: string;
  enum?: readonly string[];
  items?: { type: string };
};

export type ToolSchema = {
  type: "function";
  function: {
    name: Verb;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, JsonSchema>;
      required: string[];
      additionalProperties: false;
    };
  };
};

const units: JsonSchema = {
  type: "array",
  description: "Ids of the units this order applies to.",
  items: { type: "string" },
};

const lat: JsonSchema = { type: "number", description: "Latitude in decimal degrees." };
const lng: JsonSchema = { type: "number", description: "Longitude in decimal degrees." };

const tool = (
  name: Verb,
  description: string,
  properties: Record<string, JsonSchema>,
  required: string[],
): ToolSchema => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties: { units, ...properties }, required: ["units", ...required], additionalProperties: false },
  },
});

/** The complete tool payload sent to the model. Eight entries, always. */
export function commandTools(): ToolSchema[] {
  return [
    tool(
      "goto",
      "Fly units to a location, keeping their current relative arrangement. Use form_up instead when the units should rearrange into a shape.",
      { lat, lng, alt: { type: "number", description: "Altitude above home in metres. Omit to keep the current altitude." } },
      ["lat", "lng"],
    ),
    tool(
      "form_up",
      "Arrange units into a named formation. Give lat/lng to form up at that point, or omit both to form up in place. Heading and spacing are computed automatically.",
      {
        shape: { type: "string", description: "Formation name.", enum: FORMATION_IDS },
        lat: { type: "number", description: "Optional latitude of the formation centre." },
        lng: { type: "number", description: "Optional longitude of the formation centre." },
      },
      ["shape"],
    ),
    tool("takeoff", "Launch units and climb to an altitude above home.", { alt: { type: "number", description: "Altitude above home in metres." } }, ["alt"]),
    tool("land", "Land units at their current position.", {}, []),
    tool("halt", "Stop units immediately and hold position.", {}, []),
    tool(
      "orbit",
      "Circle units around a point at a fixed radius, spaced evenly around the ring and facing inward.",
      { lat, lng, radius: { type: "number", description: "Orbit radius in metres." } },
      ["lat", "lng", "radius"],
    ),
    tool("follow", "Keep units stationed on another unit as it moves.", { target: { type: "string", description: "Id of the unit to follow." } }, ["target"]),
    tool("look_at", "Point unit sensors at a location without moving them.", { lat, lng }, ["lat", "lng"]),
  ];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function requireUnits(args: Record<string, unknown>): UnitId[] {
  const raw = args.units;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((u) => typeof u === "string")) {
    throw new Error("missing_units: `units` must be a non-empty array of unit ids");
  }
  return raw as UnitId[];
}

function requireLatLng(args: Record<string, unknown>): { lat: number; lng: number } {
  const la = num(args.lat);
  const lo = num(args.lng);
  if (la == null || lo == null) {
    throw new Error("missing_coordinates: `lat` and `lng` must both be numbers");
  }
  return { lat: la, lng: lo };
}

/**
 * Turn a model tool call into a Command. Throws with a machine-readable prefix on bad
 * input so the agent loop can hand the message straight back to the model as a
 * correctable tool result.
 */
export function parseToolCall(name: string, args: Record<string, unknown>): Command {
  if (!isVerb(name)) throw new Error(`unknown_verb: ${name}`);
  const unitIds = requireUnits(args);

  switch (name) {
    case "goto": {
      const at = requireLatLng(args);
      const alt = num(args.alt);
      return alt == null
        ? { verb: "goto", units: unitIds, at }
        : { verb: "goto", units: unitIds, at, alt };
    }

    case "form_up": {
      const raw = typeof args.shape === "string" ? args.shape : "";
      const shape = normalizeFormationId(raw);
      if (!shape) throw new Error(`unknown_formation: ${raw}`);
      const la = num(args.lat);
      const lo = num(args.lng);
      return la != null && lo != null
        ? { verb: "form_up", units: unitIds, shape, at: { lat: la, lng: lo } }
        : { verb: "form_up", units: unitIds, shape };
    }

    case "takeoff": {
      const alt = num(args.alt);
      if (alt == null) throw new Error("missing_altitude: `alt` must be a number");
      return { verb: "takeoff", units: unitIds, alt };
    }

    case "land":
      return { verb: "land", units: unitIds };

    case "halt":
      return { verb: "halt", units: unitIds };

    case "orbit": {
      const around = requireLatLng(args);
      const radius = num(args.radius);
      if (radius == null) throw new Error("missing_radius: `radius` must be a number");
      return { verb: "orbit", units: unitIds, around, radius };
    }

    case "follow": {
      if (typeof args.target !== "string" || args.target.length === 0) {
        throw new Error("missing_target: `target` must be a unit id");
      }
      return { verb: "follow", units: unitIds, target: args.target };
    }

    case "look_at":
      return { verb: "look_at", units: unitIds, at: requireLatLng(args) };
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/tools.test.ts`
Expected: PASS — 18 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/tools.ts packages/commands/src/tools.test.ts
git commit -m "feat(commands): LLM tool schemas generated from the command union"
```

---

## Task 13: Public surface and full verification

**Files:**
- Modify: `packages/commands/src/index.ts`
- Delete: `packages/commands/src/index.test.ts`
- Create: `packages/commands/src/index.test.ts` (replaced)

- [ ] **Step 1: Write the failing test**

Replace `packages/commands/src/index.test.ts` entirely:
```ts
import { describe, expect, test } from "vitest";
import * as api from "./index.js";

describe("public surface", () => {
  test("exports the command vocabulary", () => {
    expect(api.VERBS).toBeDefined();
    expect(api.isVerb).toBeTypeOf("function");
    expect(api.unitsOf).toBeTypeOf("function");
  });

  test("exports the executor's pure half", () => {
    expect(api.plan).toBeTypeOf("function");
  });

  test("exports the policy envelope", () => {
    expect(api.check).toBeTypeOf("function");
    expect(api.DEFAULT_ENVELOPE).toBeDefined();
  });

  test("exports deconfliction", () => {
    expect(api.deconflict).toBeTypeOf("function");
  });

  test("exports the formation catalogue and geometry", () => {
    expect(api.FORMATION_IDS).toBeDefined();
    expect(api.FORMATION_LABELS).toBeDefined();
    expect(api.normalizeFormationId).toBeTypeOf("function");
    expect(api.getFormationPositions).toBeTypeOf("function");
  });

  test("exports geodesy primitives", () => {
    expect(api.distanceMeters).toBeTypeOf("function");
    expect(api.getBearing).toBeTypeOf("function");
    expect(api.movePoint).toBeTypeOf("function");
  });

  test("exports world helpers", () => {
    expect(api.unitsById).toBeTypeOf("function");
    expect(api.centroidOf).toBeTypeOf("function");
  });

  test("exports the tool surface", () => {
    expect(api.commandTools).toBeTypeOf("function");
    expect(api.parseToolCall).toBeTypeOf("function");
  });

  test("does not leak the hungarian solver — an internal detail", () => {
    expect("hungarian" in api).toBe(false);
  });
});

describe("end-to-end: tool call to targets", () => {
  test("a model tool call resolves to per-unit targets through the public API", () => {
    const world: api.WorldState = {
      units: [
        {
          id: "a",
          name: "A",
          vehicleClass: "multicopter",
          tier: { tier: "waypoint" },
          position: { lat: 45.4215, lng: -75.6972 },
          altRelM: 10,
          batteryPct: 90,
          armed: true,
          lastTelemetryAt: 1_000,
        },
        {
          id: "b",
          name: "B",
          vehicleClass: "multicopter",
          tier: { tier: "waypoint" },
          position: { lat: 45.4216, lng: -75.6972 },
          altRelM: 10,
          batteryPct: 90,
          armed: true,
          lastTelemetryAt: 1_000,
        },
      ],
      nowMs: 1_000,
    };

    const command = api.parseToolCall("form_up", {
      units: ["a", "b"],
      shape: "arrowhead",
      lat: 45.4225,
      lng: -75.6972,
    });
    expect(command.verb).toBe("form_up");

    const order: api.Order = {
      id: "o1",
      command,
      issuedBy: { kind: "agent", agentId: "ag1" },
      issuedAt: 1_000,
    };

    const verdict = api.check(
      order,
      { ...api.DEFAULT_ENVELOPE, home: { lat: 45.4215, lng: -75.6972 } },
      world,
    );

    expect(verdict.kind).toBe("pass");
    if (verdict.kind === "pass") {
      expect(verdict.targets).toHaveLength(2);
      for (const t of verdict.targets) expect(t.at).not.toBeNull();
    }
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/index.test.ts`
Expected: FAIL — `api.VERBS is undefined` (index.ts still only exports `VERSION`).

- [ ] **Step 3: Write the barrel export**

Replace `packages/commands/src/index.ts` entirely:
```ts
// The public surface of @scdrone/commands.
//
// Everything exported here is pure: no I/O, no clock, no randomness. That is what lets
// the browser and the server run identical code — the browser to draw a ghost preview,
// the server to dispatch the real order.
//
// `hungarian` is deliberately not exported. It is an implementation detail of slot
// assignment, and callers that reach for it are solving the wrong problem.

export type { AgentId, Bearing, LatLng, Meters, OrderId, UnitId } from "./types.js";

export { distanceMeters, getBearing, movePoint, offsetMeters } from "./geodesy.js";

export {
  FORMATION_IDS,
  FORMATION_LABELS,
  normalizeFormationId,
  type FormationId,
} from "./formations.js";

export {
  clampSpacingForVehicle,
  DEFAULT_SPACING_M,
  getFormationPositions,
  VEHICLE_MIN_SPACING_M,
  type VehicleClass,
} from "./formationGeometry.js";

export { assignNearestSlots, assignSlotIndices, type PositionedUnit } from "./slots.js";

export {
  centroidOf,
  positionedUnits,
  unitsById,
  type Unit,
  type UnitTier,
  type WorldState,
} from "./world.js";

export {
  isVerb,
  unitsOf,
  VERBS,
  type Command,
  type Issuer,
  type Order,
  type UnitTarget,
  type Verb,
} from "./command.js";

export { plan } from "./plan.js";

export {
  check,
  DEFAULT_ENVELOPE,
  type Envelope,
  type Rule,
  type Verdict,
  type Violation,
} from "./envelope.js";

export { deconflict, type Claim, type Conflict } from "./deconflict.js";

export { commandTools, parseToolCall, type ToolSchema } from "./tools.js";
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/commands && npx vitest run src/index.test.ts`
Expected: PASS — 10 tests.

- [ ] **Step 5: Run the full suite**

Run: `cd ~/Projects/scdrone && npm test`
Expected: PASS — 154 tests across 12 files, 0 failures.

- [ ] **Step 6: Verify types compile clean**

Run: `cd ~/Projects/scdrone && npm run typecheck`
Expected: no output, exit 0.

- [ ] **Step 7: Verify the zero-dependency constraint holds**

Run:
```bash
cd ~/Projects/scdrone
node -e "const p=require('./packages/commands/package.json'); const d=p.dependencies||{}; if(Object.keys(d).length) { console.error('FAIL: runtime deps present:', Object.keys(d)); process.exit(1); } console.log('OK: zero runtime dependencies');"
```
Expected: `OK: zero runtime dependencies`.

- [ ] **Step 8: Verify the package builds**

Run: `cd ~/Projects/scdrone && npm run build`
Expected: exit 0, `packages/commands/dist/` populated with `.js` and `.d.ts` files.

- [ ] **Step 9: Commit**

```bash
cd ~/Projects/scdrone
git add packages/commands/src/index.ts packages/commands/src/index.test.ts
git commit -m "feat(commands): public barrel export and end-to-end verification"
```

---

## Spec coverage

What this plan implements, and where the rest lands.

| Spec section | Covered by |
|---|---|
| §3.1 Command type | Task 8 |
| §3.2 Three rules (explicit units / symbols not geometry / no derived params) | Task 8 encodes them in the type; Task 12 asserts no `bearing_deg` or `spacing_m` reaches the model |
| §3.3 Provenance envelope (`Order`, `Issuer`) | Task 8 |
| §3.4 `plan()` pure half | Task 9 |
| §3.4 `dispatch()` I/O half | **Plan 2** — needs MQTT |
| §3.5 Capability tiers | Task 7 defines `UnitTier`. Nothing branches on it here, and that is correct: `plan()` exists to resolve intent into waypoints, so it is only ever called for `waypoint`-tier units. The branch — pass the command through for `intent`-tier, call `plan()` for `waypoint`-tier — belongs in `dispatch()` in **Plan 2**. |
| §3.6 Swarms → control groups | **Plan 2** (schema) and **Plan 3** (UI). Nothing in this package knows what a swarm is, which is the point. |
| §3.7 Generated tool surface | Task 12 |
| §4.3 Policy envelope | Task 10 |
| §4.4 Deconfliction | Task 11 |
| §4.1–4.2 Agent delegation and event wake | **Plan 4** |
| §5 Map and renderer | **Plan 3** |
| §6 Design system | **Plan 3** |

---

## Done criteria

Plan 1 is complete when all of the following hold:

- [ ] `npm test` passes with 154 tests, 0 failures
- [ ] `npm run typecheck` exits 0
- [ ] `npm run build` exits 0 and emits declarations
- [ ] `packages/commands/package.json` has no `dependencies` key
- [ ] Adding a formation id without geometry is a compile error (verified in Task 4 Step 5)
- [ ] `hungarian` is not reachable from the package index

**Next:** Plan 2 — `packages/bridge` and `dispatch()`, ending at a `curl` that flies a SITL drone.
