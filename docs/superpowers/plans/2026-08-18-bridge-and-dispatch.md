# scdrone Plan 2 — Bridge & Dispatch Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make a `curl` fly a drone. `POST /api/command` with a Command → envelope check → `dispatch()` → MQTT → MAVLink bridge → ArduPilot SITL moves.

**Architecture:** Plan 1 built the pure half (`plan()` resolves a Command into `UnitTarget[]`). This plan builds the I/O half. A new `packages/runtime` holds everything that touches the world — MQTT, live telemetry, the unit registry, `dispatch()`, and verification. `packages/bridge` is the MAVLink↔MQTT translator, ported near-verbatim from FLAI. `apps/web` is a thin Next.js entry point.

**Tech Stack:** TypeScript 5.7 (ESM, strict), npm workspaces, Vitest, `mqtt`, `pg`, `node-mavlink`, Next.js 15, Docker Compose (Postgres + Mosquitto), ArduPilot SITL.

**Spec:** `docs/superpowers/specs/2026-08-18-scdrone-design.md` §2, §3.4, §3.5, §7, §8.

---

## Spec amendment

The spec's §2.2 repo layout lists `packages/{commands,bridge,commander}` + `apps/web`. This plan adds **`packages/runtime`**, holding the I/O layer that both `apps/web` (this plan) and `packages/commander` (Plan 4) need. Without it, `dispatch()` would have to live in either `commands` (breaking its zero-dependency, zero-I/O constraint) or `commander` (which does not exist yet and which the web app should not depend on). Task 1 updates the spec.

---

## The critical porting constraint

`packages/bridge` is ported from `FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js` — 1,691 lines encoding empirically-derived ArduPilot behaviour:

- ArduCopter **rejects** `MAV_CMD_DO_REPOSITION`; only `SET_POSITION_TARGET_GLOBAL_INT` works.
- Position targets must be sent as a **repeat burst** (default 3) — a single send is often dropped.
- `DO_SET_MODE` needs a settling delay (default 350 ms) before position targets, or the vehicle is not yet in GUIDED when the target lands.
- `NAV_TAKEOFF` must wait for `SAFETY_ARMED` on HEARTBEAT, with a cooldown to stop `COMMAND_ACK FAILED` spam.
- Rovers NAK `NAV_TAKEOFF` entirely and must never receive one.

**These constants are not style. Do not tune, simplify, or "clean up" this file.** Port it, adapt only what the task names.

---

## File Structure

| File | Responsibility |
|---|---|
| `docker-compose.yml` | Postgres 16 + Mosquitto. No llama.cpp yet (Plan 4). |
| `mosquitto.conf` | Anonymous localhost broker, MQTT + WebSocket listeners. |
| `db/init.sql` | `units` and `orders` tables. Rebased, not migrated. |
| `packages/bridge/src/bridge.js` | MAVLink ↔ MQTT. Ported near-verbatim. |
| `packages/runtime/src/config.ts` | Typed env reader. One place that touches `process.env`. |
| `packages/runtime/src/db.ts` | `pg` pool. |
| `packages/runtime/src/telemetry.ts` | Bridge JSON → typed `TelemetrySample`. Pure. |
| `packages/runtime/src/telemetryCache.ts` | MQTT subscription → live in-memory samples. |
| `packages/runtime/src/registry.ts` | DB-backed `UnitId` → topic / sysid / class / tier. |
| `packages/runtime/src/worldSnapshot.ts` | Registry + cache → a `WorldState` for `plan()`. |
| `packages/runtime/src/mqttClient.ts` | Shared publisher with connection lifecycle. |
| `packages/runtime/src/dispatch.ts` | `UnitTarget[]` → MQTT. The tier branch lives here. |
| `packages/runtime/src/verify.ts` | Confirm an order took effect. |
| `packages/runtime/src/index.ts` | Barrel. |
| `apps/web/app/api/command/route.ts` | `POST` a Command → check → dispatch. |
| `scripts/sitl-smoke.mjs` | Scripted end-to-end proof. |

---

## Task 1: Infrastructure — Docker, schema, runtime package

**Files:**
- Create: `docker-compose.yml`, `mosquitto.conf`, `db/init.sql`, `.env.example`
- Create: `packages/runtime/package.json`, `packages/runtime/tsconfig.json`, `packages/runtime/vitest.config.ts`
- Modify: `docs/superpowers/specs/2026-08-18-scdrone-design.md` (§2.2 layout)

- [ ] **Step 1: Write the compose file**

`docker-compose.yml`:
```yaml
services:
  postgres:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: scdrone
      POSTGRES_PASSWORD: scdrone
      POSTGRES_DB: scdrone
    ports:
      - "5433:5432"
    volumes:
      - scdrone-pg:/var/lib/postgresql/data
      - ./db/init.sql:/docker-entrypoint-initdb.d/init.sql:ro
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U scdrone"]
      interval: 3s
      timeout: 3s
      retries: 20

  mosquitto:
    image: eclipse-mosquitto:2
    ports:
      - "1884:1883"
      - "9002:9001"
    volumes:
      - ./mosquitto.conf:/mosquitto/config/mosquitto.conf:ro

volumes:
  scdrone-pg:
```

Ports are deliberately offset (5433, 1884, 9002) so scdrone can run alongside a live
FLAI stack without colliding on 5432/1883/9001.

`mosquitto.conf`:
```
listener 1883
protocol mqtt
allow_anonymous true

listener 9001
protocol websockets
allow_anonymous true
```

- [ ] **Step 2: Write the schema**

`db/init.sql`:
```sql
-- scdrone schema. Pre-release: this file is rebased, never migrated.

CREATE TABLE units (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL UNIQUE,
  vehicle_class TEXT NOT NULL DEFAULT 'multicopter'
                CHECK (vehicle_class IN ('multicopter','rover','fixed_wing')),
  -- How this unit accepts orders. 'waypoint' units need plan() to resolve
  -- intent into coordinates; 'intent' units resolve it themselves onboard.
  tier          TEXT NOT NULL DEFAULT 'waypoint'
                CHECK (tier IN ('waypoint','intent')),
  -- Verbs an 'intent' unit accepts directly. Empty for 'waypoint' units.
  intent_verbs  TEXT[] NOT NULL DEFAULT '{}',
  -- MAVLink system id. The bridge addresses vehicles by this.
  sysid         INTEGER NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit log. Approve-by-exception needs a record of what was approved, what
-- auto-passed, and what each agent actually did. Also the primary tool for
-- answering "why did it do that".
CREATE TABLE orders (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  command      JSONB NOT NULL,
  issued_by    JSONB NOT NULL,
  verdict      TEXT NOT NULL CHECK (verdict IN ('pass','violate','exceeds-authority')),
  violations   JSONB NOT NULL DEFAULT '[]',
  targets      JSONB NOT NULL DEFAULT '[]',
  dispatched   BOOLEAN NOT NULL DEFAULT false,
  issued_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX orders_issued_at_idx ON orders (issued_at DESC);

-- Two SITL copters, matching the default ArduPilot SITL sysids.
INSERT INTO units (name, vehicle_class, tier, sysid) VALUES
  ('SITL-1', 'multicopter', 'waypoint', 1),
  ('SITL-2', 'multicopter', 'waypoint', 2);
```

- [ ] **Step 3: Write `.env.example`**

`.env.example`:
```bash
# Postgres
DATABASE_URL=postgres://scdrone:scdrone@127.0.0.1:5433/scdrone

# MQTT
MQTT_URL=mqtt://127.0.0.1:1884
MQTT_COMMAND_PREFIX=gcs/commands
MQTT_TELEMETRY_PREFIX=telemetry/drone

# MAVLink bridge
MAVLINK_UDP_PORT=14550
MAVLINK_UDP_HOST=0.0.0.0

# Safety envelope. These are the hard limits; nothing overrides them at runtime.
SCDRONE_HOME_LAT=-35.363262
SCDRONE_HOME_LNG=149.165237
SCDRONE_GEOFENCE_RADIUS_M=1000
SCDRONE_ALT_CEILING_M=120
SCDRONE_MIN_SPACING_M=5
SCDRONE_BATTERY_RESERVE_PCT=20
```

The default home is ArduPilot SITL's default start location (CMAC, Canberra), so a
fresh SITL is inside the geofence with no configuration.

- [ ] **Step 4: Create the runtime package**

`packages/runtime/package.json`:
```json
{
  "name": "@scdrone/runtime",
  "version": "0.0.0",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": {
    "test": "vitest run",
    "typecheck": "tsc --noEmit",
    "build": "tsc"
  },
  "dependencies": {
    "@scdrone/commands": "*",
    "mqtt": "^5.10.1",
    "pg": "^8.13.1"
  },
  "devDependencies": {
    "@types/pg": "^8.11.10",
    "vitest": "^2.1.8"
  }
}
```

Unlike `@scdrone/commands`, this package *does* have runtime dependencies — that is the
whole point of the split. `commands` stays pure; `runtime` owns the I/O.

`packages/runtime/tsconfig.json`:
```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "outDir": "dist", "rootDir": "src" },
  "include": ["src/**/*"],
  "exclude": ["src/**/*.test.ts"]
}
```

`packages/runtime/vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["src/**/*.test.ts"], environment: "node" },
});
```

- [ ] **Step 5: Amend the spec**

In `docs/superpowers/specs/2026-08-18-scdrone-design.md`, find the §2.2 repo layout block and replace:

```
  packages/
    commands/        # command vocabulary, geometry, envelope, deconfliction. Zero deps.
    bridge/          # MAVLink ↔ MQTT (ported)
    commander/       # agent runtime process
```

with:

```
  packages/
    commands/        # command vocabulary, geometry, envelope, deconfliction. Zero deps.
    runtime/         # I/O layer: MQTT, telemetry cache, unit registry, dispatch, verify
    bridge/          # MAVLink ↔ MQTT (ported)
    commander/       # agent runtime process
```

- [ ] **Step 6: Bring the stack up and verify**

Run:
```bash
cd ~/Projects/scdrone && npm install && docker compose up -d
```
Then wait for health and check both services:
```bash
cd ~/Projects/scdrone
docker compose ps
docker compose exec -T postgres psql -U scdrone -d scdrone -c "\dt"
docker compose exec -T postgres psql -U scdrone -d scdrone -c "SELECT name, sysid, tier FROM units ORDER BY sysid;"
```
Expected: `units` and `orders` tables listed; two rows `SITL-1 | 1 | waypoint` and `SITL-2 | 2 | waypoint`.

Verify the broker accepts a round trip:
```bash
cd ~/Projects/scdrone
node -e "
const mqtt=require('mqtt');
const c=mqtt.connect('mqtt://127.0.0.1:1884');
c.on('connect',()=>{c.subscribe('scdrone/selftest',()=>c.publish('scdrone/selftest','ok'));});
c.on('message',(t,m)=>{console.log('BROKER OK:',t,m.toString());c.end();process.exit(0);});
setTimeout(()=>{console.error('BROKER FAIL: no message in 5s');process.exit(1);},5000);
"
```
Expected: `BROKER OK: scdrone/selftest ok`.

- [ ] **Step 7: Commit**

```bash
cd ~/Projects/scdrone
git add docker-compose.yml mosquitto.conf db/init.sql .env.example packages/runtime docs/superpowers/specs/2026-08-18-scdrone-design.md package-lock.json
git commit -m "chore: postgres + mosquitto stack, schema, and @scdrone/runtime package"
```

---

## Task 2: Telemetry parsing

**Files:**
- Create: `packages/runtime/src/telemetry.ts`
- Test: `packages/runtime/src/telemetry.test.ts`

Ported from `FLAI_GCS_Version/frontend/src/lib/mqtt-telemetry.ts`. Pure — no I/O.

The bridge publishes this shape (confirmed by reading its publish path):
```json
{"vehicle_id":"drone-1","vehicle_type":"multicopter","latitude":-35.36,"longitude":149.16,
 "altitude":584.2,"relative_alt_m":10.5,"speed_m_s":3.2,"heading_deg":91.4,
 "battery_percent":87,"armed":true,"mode_id":4,"mode":"GUIDED","ekf_ok":true}
```

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/telemetry.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { parseTelemetry } from "./telemetry.js";

const full = {
  vehicle_id: "drone-1",
  vehicle_type: "multicopter",
  latitude: -35.363262,
  longitude: 149.165237,
  altitude: 584.2,
  relative_alt_m: 10.5,
  speed_m_s: 3.2,
  heading_deg: 91.4,
  battery_percent: 87,
  armed: true,
  mode_id: 4,
  mode: "GUIDED",
  ekf_ok: true,
};

describe("parseTelemetry", () => {
  test("reads a full bridge payload", () => {
    const s = parseTelemetry(JSON.stringify(full), 1_000)!;
    expect(s.lat).toBeCloseTo(-35.363262, 6);
    expect(s.lng).toBeCloseTo(149.165237, 6);
    expect(s.altRelM).toBe(10.5);
    expect(s.batteryPct).toBe(87);
    expect(s.headingDeg).toBe(91.4);
    expect(s.armed).toBe(true);
    expect(s.mode).toBe("GUIDED");
    expect(s.receivedAt).toBe(1_000);
  });

  test("accepts a minimal payload with only a position", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75 }), 1)!;
    expect(s.lat).toBe(45);
    expect(s.lng).toBe(-75);
    expect(s.altRelM).toBeNull();
    expect(s.batteryPct).toBeNull();
    expect(s.armed).toBe(false);
  });

  test("returns null when position is missing", () => {
    expect(parseTelemetry(JSON.stringify({ battery_percent: 50 }), 1)).toBeNull();
  });

  test("returns null on non-numeric coordinates", () => {
    expect(parseTelemetry(JSON.stringify({ latitude: "n/a", longitude: -75 }), 1)).toBeNull();
  });

  test("returns null on out-of-range coordinates", () => {
    expect(parseTelemetry(JSON.stringify({ latitude: 91, longitude: 0 }), 1)).toBeNull();
    expect(parseTelemetry(JSON.stringify({ latitude: 0, longitude: 181 }), 1)).toBeNull();
  });

  test("returns null on malformed JSON rather than throwing", () => {
    expect(parseTelemetry("{not json", 1)).toBeNull();
  });

  test("returns null on a JSON array", () => {
    expect(parseTelemetry("[1,2,3]", 1)).toBeNull();
  });

  test("accepts the MQTTX batch format — an array wrapper with one object", () => {
    // MQTTX and some sim tools publish [{...}] rather than {...}.
    const s = parseTelemetry(JSON.stringify([full]), 5)!;
    expect(s.lat).toBeCloseTo(-35.363262, 6);
    expect(s.receivedAt).toBe(5);
  });

  test("tolerates lat/lon aliases", () => {
    const s = parseTelemetry(JSON.stringify({ lat: 45, lon: -75 }), 1)!;
    expect(s.lat).toBe(45);
    expect(s.lng).toBe(-75);
  });

  test("clamps a battery percentage outside 0-100 to null", () => {
    const s = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, battery_percent: 240 }), 1)!;
    expect(s.batteryPct).toBeNull();
  });

  test("normalises heading into [0, 360)", () => {
    const a = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, heading_deg: 370 }), 1)!;
    const b = parseTelemetry(JSON.stringify({ latitude: 45, longitude: -75, heading_deg: -10 }), 1)!;
    expect(a.headingDeg).toBeCloseTo(10, 6);
    expect(b.headingDeg).toBeCloseTo(350, 6);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/telemetry.test.ts`
Expected: FAIL — `Failed to resolve import "./telemetry.js"`.

- [ ] **Step 3: Write the implementation**

`packages/runtime/src/telemetry.ts`:
```ts
// Bridge telemetry JSON → a typed sample. Pure: takes the raw payload and a
// caller-supplied timestamp, reads no clock.
//
// Every field except position is optional, because a vehicle that has a GPS fix but
// has not yet reported battery or heading is still a vehicle we can see and command.
// Position is the one thing without which a sample is useless, so its absence returns
// null rather than a half-populated record.
//
// Ported from FLAI_GCS_Version/frontend/src/lib/mqtt-telemetry.ts.

export type TelemetrySample = {
  lat: number;
  lng: number;
  /** Metres above home, or null if the vehicle has not reported it. */
  altRelM: number | null;
  /** Metres above mean sea level, or null. */
  altMslM: number | null;
  speedMps: number | null;
  /** Degrees, normalised to [0, 360). */
  headingDeg: number | null;
  batteryPct: number | null;
  armed: boolean;
  /** Flight-mode name, e.g. "GUIDED". */
  mode: string | null;
  ekfOk: boolean | null;
  /** Epoch ms, supplied by the caller. */
  receivedAt: number;
};

const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;

function pick(o: Record<string, unknown>, ...keys: string[]): number | null {
  for (const k of keys) {
    const n = num(o[k]);
    if (n != null) return n;
  }
  return null;
}

export function parseTelemetry(raw: string, receivedAt: number): TelemetrySample | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  // MQTTX and some sim tools wrap the payload in a single-element array.
  const obj = Array.isArray(parsed) ? parsed[0] : parsed;
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
  const o = obj as Record<string, unknown>;

  const lat = pick(o, "latitude", "lat");
  const lng = pick(o, "longitude", "lng", "lon");
  if (lat == null || lng == null) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

  const battery = pick(o, "battery_percent", "batteryPct");
  const heading = pick(o, "heading_deg", "headingDeg");
  // Normalise into [0, 360). The +360 correction is applied ONLY when the modulo is
  // negative: doing it unconditionally routes every in-range value through a float
  // add-then-subtract that does not round-trip — 91.4 comes back as 91.39999999999998,
  // and 2368 of 3600 tenth-degree headings are altered that way.
  const headingDeg =
    heading == null ? null : heading % 360 < 0 ? (heading % 360) + 360 : heading % 360;

  return {
    lat,
    lng,
    altRelM: pick(o, "relative_alt_m", "altRelM"),
    altMslM: pick(o, "altitude", "altMslM"),
    speedMps: pick(o, "speed_m_s", "speedMps"),
    headingDeg,
    // A percentage outside 0-100 is a sensor fault, not a reading. Null beats a
    // number the safety envelope would then act on.
    batteryPct: battery != null && battery >= 0 && battery <= 100 ? battery : null,
    armed: o.armed === true,
    mode: typeof o.mode === "string" ? o.mode : null,
    ekfOk: typeof o.ekf_ok === "boolean" ? o.ekf_ok : null,
    receivedAt,
  };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/telemetry.test.ts`
Expected: PASS — 11 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/telemetry.ts packages/runtime/src/telemetry.test.ts
git commit -m "feat(runtime): bridge telemetry parsing"
```

---

## Task 3: Config and database pool

**Files:**
- Create: `packages/runtime/src/config.ts`
- Create: `packages/runtime/src/db.ts`
- Test: `packages/runtime/src/config.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/config.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { readConfig } from "./config.js";

const base = {
  DATABASE_URL: "postgres://u:p@127.0.0.1:5433/scdrone",
  MQTT_URL: "mqtt://127.0.0.1:1884",
};

describe("readConfig", () => {
  test("reads a complete environment", () => {
    const c = readConfig({
      ...base,
      MQTT_COMMAND_PREFIX: "gcs/commands",
      MQTT_TELEMETRY_PREFIX: "telemetry/drone",
      SCDRONE_HOME_LAT: "-35.363262",
      SCDRONE_HOME_LNG: "149.165237",
      SCDRONE_ALT_CEILING_M: "90",
      SCDRONE_GEOFENCE_RADIUS_M: "500",
    });
    expect(c.databaseUrl).toBe(base.DATABASE_URL);
    expect(c.mqttUrl).toBe(base.MQTT_URL);
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.envelope.altCeilingM).toBe(90);
    expect(c.envelope.geofenceRadiusM).toBe(500);
    expect(c.envelope.home.lat).toBeCloseTo(-35.363262, 6);
  });

  test("applies defaults for optional values", () => {
    const c = readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75" });
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.telemetryPrefix).toBe("telemetry/drone");
    expect(c.envelope.altCeilingM).toBe(120);
    expect(c.envelope.minSpacingM).toBe(5);
    expect(c.envelope.batteryReservePct).toBe(20);
  });

  test("strips a trailing slash from topic prefixes", () => {
    const c = readConfig({
      ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75",
      MQTT_COMMAND_PREFIX: "gcs/commands/", MQTT_TELEMETRY_PREFIX: "telemetry/drone/",
    });
    expect(c.commandPrefix).toBe("gcs/commands");
    expect(c.telemetryPrefix).toBe("telemetry/drone");
  });

  test("throws naming the missing variable", () => {
    expect(() => readConfig({ MQTT_URL: base.MQTT_URL })).toThrowError(/DATABASE_URL/);
    expect(() => readConfig({ DATABASE_URL: base.DATABASE_URL })).toThrowError(/MQTT_URL/);
  });

  test("throws when home is not set — the geofence has no meaning without it", () => {
    expect(() => readConfig(base)).toThrowError(/SCDRONE_HOME_LAT/);
  });

  test("throws on a non-numeric numeric setting rather than silently defaulting", () => {
    expect(() =>
      readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75", SCDRONE_ALT_CEILING_M: "high" }),
    ).toThrowError(/SCDRONE_ALT_CEILING_M/);
  });

  test("refuses a non-positive geofence radius", () => {
    expect(() =>
      readConfig({ ...base, SCDRONE_HOME_LAT: "45", SCDRONE_HOME_LNG: "-75", SCDRONE_GEOFENCE_RADIUS_M: "0" }),
    ).toThrowError(/SCDRONE_GEOFENCE_RADIUS_M/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/config.test.ts`
Expected: FAIL — `Failed to resolve import "./config.js"`.

- [ ] **Step 3: Write the implementation**

`packages/runtime/src/config.ts`:
```ts
// The one place in the runtime that reads environment variables. Everything else takes
// a Config. That keeps the rest of the package testable without touching process.env,
// and makes a misconfiguration fail once, loudly, at startup.

import type { Envelope } from "@scdrone/commands";

export type Config = {
  databaseUrl: string;
  mqttUrl: string;
  commandPrefix: string;
  telemetryPrefix: string;
  envelope: Envelope;
};

type Env = Record<string, string | undefined>;

function required(env: Env, key: string): string {
  const v = env[key]?.trim();
  if (!v) throw new Error(`config: ${key} is required`);
  return v;
}

/** Parse a numeric setting. Throws rather than defaulting — a typo in a safety limit
 *  must not silently fall back to a value the operator did not choose. */
function requiredNum(env: Env, key: string): number {
  const raw = required(env, key);
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`config: ${key} must be a number, got "${raw}"`);
  return n;
}

function optionalNum(env: Env, key: string, fallback: number, positive = false): number {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`config: ${key} must be a number, got "${raw}"`);
  if (positive && n <= 0) throw new Error(`config: ${key} must be greater than 0, got ${n}`);
  return n;
}

const stripSlash = (s: string): string => s.replace(/\/+$/, "");

export function readConfig(env: Env = process.env): Config {
  return {
    databaseUrl: required(env, "DATABASE_URL"),
    mqttUrl: required(env, "MQTT_URL"),
    commandPrefix: stripSlash(env.MQTT_COMMAND_PREFIX?.trim() || "gcs/commands"),
    telemetryPrefix: stripSlash(env.MQTT_TELEMETRY_PREFIX?.trim() || "telemetry/drone"),
    envelope: {
      home: { lat: requiredNum(env, "SCDRONE_HOME_LAT"), lng: requiredNum(env, "SCDRONE_HOME_LNG") },
      geofenceRadiusM: optionalNum(env, "SCDRONE_GEOFENCE_RADIUS_M", 1_000, true),
      altCeilingM: optionalNum(env, "SCDRONE_ALT_CEILING_M", 120),
      altFloorM: optionalNum(env, "SCDRONE_ALT_FLOOR_M", 0),
      minSpacingM: optionalNum(env, "SCDRONE_MIN_SPACING_M", 5),
      batteryReservePct: optionalNum(env, "SCDRONE_BATTERY_RESERVE_PCT", 20),
      maxUnitsPerAgent: optionalNum(env, "SCDRONE_MAX_UNITS_PER_AGENT", 12),
    },
  };
}
```

`packages/runtime/src/db.ts`:
```ts
// Single shared pg pool. No ORM — raw SQL, same as the predecessor project, because
// that was never the part that hurt.

import { Pool } from "pg";

let pool: Pool | null = null;

export function getPool(databaseUrl: string): Pool {
  if (!pool) {
    pool = new Pool({
      connectionString: databaseUrl,
      max: 8,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return pool;
}

/** Close the shared pool. Tests and clean shutdown only. */
export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/config.test.ts`
Expected: PASS — 7 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/config.ts packages/runtime/src/config.test.ts packages/runtime/src/db.ts
git commit -m "feat(runtime): typed config reader and database pool"
```

---

## Task 4: Unit registry

**Files:**
- Create: `packages/runtime/src/registry.ts`
- Test: `packages/runtime/src/registry.test.ts`

The registry answers: given a `UnitId`, where do I publish, and what does that unit accept?

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/registry.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { commandTopic, rowToUnitRecord, telemetryTopic, type UnitRow } from "./registry.js";

const row: UnitRow = {
  id: "11111111-1111-1111-1111-111111111111",
  name: "SITL-1",
  vehicle_class: "multicopter",
  tier: "waypoint",
  intent_verbs: [],
  sysid: 1,
};

describe("rowToUnitRecord", () => {
  test("maps a waypoint-tier row", () => {
    const r = rowToUnitRecord(row);
    expect(r.id).toBe(row.id);
    expect(r.name).toBe("SITL-1");
    expect(r.vehicleClass).toBe("multicopter");
    expect(r.sysid).toBe(1);
    expect(r.tier).toEqual({ tier: "waypoint" });
  });

  test("maps an intent-tier row, carrying its verb list", () => {
    const r = rowToUnitRecord({ ...row, tier: "intent", intent_verbs: ["goto", "orbit"] });
    expect(r.tier).toEqual({ tier: "intent", verbs: ["goto", "orbit"] });
  });

  test("an intent-tier row with no verbs is still intent-tier, with an empty list", () => {
    const r = rowToUnitRecord({ ...row, tier: "intent", intent_verbs: [] });
    expect(r.tier).toEqual({ tier: "intent", verbs: [] });
  });

  test("rejects an unknown tier rather than guessing", () => {
    expect(() => rowToUnitRecord({ ...row, tier: "psychic" as UnitRow["tier"] })).toThrowError(
      /unknown_tier: psychic/,
    );
  });

  test("rejects a non-positive sysid — MAVLink system ids start at 1", () => {
    expect(() => rowToUnitRecord({ ...row, sysid: 0 })).toThrowError(/invalid_sysid/);
  });
});

describe("topics", () => {
  test("builds a command topic from prefix, sysid and verb", () => {
    expect(commandTopic("gcs/commands", 1, "goto")).toBe("gcs/commands/drone/1/goto");
    expect(commandTopic("gcs/commands", 7, "takeoff")).toBe("gcs/commands/drone/7/takeoff");
  });

  test("builds a telemetry topic from prefix and sysid", () => {
    expect(telemetryTopic("telemetry/drone", 3)).toBe("telemetry/drone/3");
  });

  test("tolerates a prefix with a trailing slash", () => {
    expect(commandTopic("gcs/commands/", 1, "arm")).toBe("gcs/commands/drone/1/arm");
    expect(telemetryTopic("telemetry/drone/", 3)).toBe("telemetry/drone/3");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/registry.test.ts`
Expected: FAIL — `Failed to resolve import "./registry.js"`.

- [ ] **Step 3: Write the implementation**

`packages/runtime/src/registry.ts`:
```ts
// The unit registry: who exists, how to reach them, and what they accept.
//
// Row mapping is separated from the query so the mapping is testable without a
// database. `loadUnits` is the only function here that does I/O.

import type { Pool } from "pg";
import type { UnitId, UnitTier, VehicleClass } from "@scdrone/commands";

/** A row of the `units` table, exactly as Postgres returns it. */
export type UnitRow = {
  id: string;
  name: string;
  vehicle_class: VehicleClass;
  tier: "waypoint" | "intent";
  intent_verbs: string[];
  sysid: number;
};

/** A unit as the runtime uses it: identity, addressing, and capability. */
export type UnitRecord = {
  id: UnitId;
  name: string;
  vehicleClass: VehicleClass;
  tier: UnitTier;
  /** MAVLink system id — how the bridge addresses this vehicle. */
  sysid: number;
};

const stripSlash = (s: string): string => s.replace(/\/+$/, "");

export function commandTopic(prefix: string, sysid: number, verb: string): string {
  return `${stripSlash(prefix)}/drone/${sysid}/${verb}`;
}

export function telemetryTopic(prefix: string, sysid: number): string {
  return `${stripSlash(prefix)}/${sysid}`;
}

export function rowToUnitRecord(row: UnitRow): UnitRecord {
  if (!Number.isInteger(row.sysid) || row.sysid < 1 || row.sysid > 255) {
    throw new Error(`invalid_sysid: ${row.name} has sysid ${row.sysid}, must be 1-255`);
  }
  let tier: UnitTier;
  if (row.tier === "waypoint") tier = { tier: "waypoint" };
  else if (row.tier === "intent") tier = { tier: "intent", verbs: row.intent_verbs ?? [] };
  else throw new Error(`unknown_tier: ${row.tier}`);

  return { id: row.id, name: row.name, vehicleClass: row.vehicle_class, tier, sysid: row.sysid };
}

/** Load every unit. Small fleets; no pagination. */
export async function loadUnits(pool: Pool): Promise<UnitRecord[]> {
  const { rows } = await pool.query<UnitRow>(
    `SELECT id, name, vehicle_class, tier, intent_verbs, sysid FROM units ORDER BY sysid`,
  );
  return rows.map(rowToUnitRecord);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/registry.test.ts`
Expected: PASS — 8 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/registry.ts packages/runtime/src/registry.test.ts
git commit -m "feat(runtime): unit registry with capability tiers and topic addressing"
```

---

## Task 5: Telemetry cache and world snapshot

**Files:**
- Create: `packages/runtime/src/telemetryCache.ts`
- Create: `packages/runtime/src/worldSnapshot.ts`
- Test: `packages/runtime/src/telemetryCache.test.ts`
- Test: `packages/runtime/src/worldSnapshot.test.ts`

- [ ] **Step 1: Write the failing tests**

`packages/runtime/src/telemetryCache.test.ts`:
```ts
import { beforeEach, describe, expect, test } from "vitest";
import { TelemetryCache } from "./telemetryCache.js";
import type { TelemetrySample } from "./telemetry.js";

const sample = (lat: number, at: number): TelemetrySample => ({
  lat, lng: -75, altRelM: 10, altMslM: null, speedMps: null,
  headingDeg: null, batteryPct: 90, armed: true, mode: "GUIDED",
  ekfOk: true, receivedAt: at,
});

describe("TelemetryCache", () => {
  let cache: TelemetryCache;
  beforeEach(() => { cache = new TelemetryCache(); });

  test("returns null for a sysid never seen", () => {
    expect(cache.get(1)).toBeNull();
  });

  test("stores and returns the latest sample", () => {
    cache.put(1, sample(45, 100));
    expect(cache.get(1)!.lat).toBe(45);
  });

  test("a newer sample replaces an older one", () => {
    cache.put(1, sample(45, 100));
    cache.put(1, sample(46, 200));
    expect(cache.get(1)!.lat).toBe(46);
  });

  test("an out-of-order sample is discarded, not applied", () => {
    // UDP telemetry can arrive reordered. Applying a stale sample would teleport a
    // unit backwards on the map and, worse, feed a stale position to the planner.
    cache.put(1, sample(46, 200));
    cache.put(1, sample(45, 100));
    expect(cache.get(1)!.lat).toBe(46);
  });

  test("keeps sysids independent", () => {
    cache.put(1, sample(45, 100));
    cache.put(2, sample(46, 100));
    expect(cache.get(1)!.lat).toBe(45);
    expect(cache.get(2)!.lat).toBe(46);
  });

  test("reports a sample's age against a supplied clock", () => {
    cache.put(1, sample(45, 1_000));
    expect(cache.ageOf(1, 6_000)).toBe(5_000);
  });

  test("reports null age for an unseen sysid", () => {
    expect(cache.ageOf(9, 1_000)).toBeNull();
  });

  test("treats a sample older than the staleness window as absent", () => {
    cache.put(1, sample(45, 1_000));
    expect(cache.getFresh(1, 6_000, 10_000)).not.toBeNull();
    expect(cache.getFresh(1, 12_000, 10_000)).toBeNull();
  });

  test("lists the sysids it currently holds", () => {
    cache.put(2, sample(45, 1));
    cache.put(1, sample(45, 1));
    expect(cache.sysids().sort()).toEqual([1, 2]);
  });
});
```

`packages/runtime/src/worldSnapshot.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { TelemetryCache } from "./telemetryCache.js";
import { buildWorldState } from "./worldSnapshot.js";
import type { TelemetrySample } from "./telemetry.js";
import type { UnitRecord } from "./registry.js";

const unit = (id: string, sysid: number): UnitRecord => ({
  id, name: `U${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});

const sample = (lat: number, at: number): TelemetrySample => ({
  lat, lng: -75, altRelM: 12, altMslM: null, speedMps: null,
  headingDeg: null, batteryPct: 77, armed: true, mode: "GUIDED",
  ekfOk: true, receivedAt: at,
});

describe("buildWorldState", () => {
  test("joins registry rows to live telemetry", () => {
    const cache = new TelemetryCache();
    cache.put(1, sample(45, 900));
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.nowMs).toBe(1_000);
    expect(w.units).toHaveLength(1);
    expect(w.units[0]!.position).toEqual({ lat: 45, lng: -75 });
    expect(w.units[0]!.batteryPct).toBe(77);
    expect(w.units[0]!.altRelM).toBe(12);
    expect(w.units[0]!.armed).toBe(true);
  });

  test("includes a unit with no telemetry, but with a null position", () => {
    // The unit exists and must be listed — a command naming it should fail with
    // "no_position", which is actionable, rather than "unknown_unit", which is wrong.
    const w = buildWorldState([unit("a", 1)], new TelemetryCache(), 1_000, 10_000);
    expect(w.units).toHaveLength(1);
    expect(w.units[0]!.position).toBeNull();
  });

  test("treats stale telemetry as no telemetry", () => {
    const cache = new TelemetryCache();
    cache.put(1, sample(45, 1_000));
    const w = buildWorldState([unit("a", 1)], cache, 20_000, 10_000);
    expect(w.units[0]!.position).toBeNull();
  });

  test("defaults battery to 0 when unknown so the reserve check errs safe", () => {
    const cache = new TelemetryCache();
    cache.put(1, { ...sample(45, 900), batteryPct: null });
    const w = buildWorldState([unit("a", 1)], cache, 1_000, 10_000);
    expect(w.units[0]!.batteryPct).toBe(0);
  });

  test("carries the registry's tier onto the world unit", () => {
    const u: UnitRecord = { ...unit("a", 1), tier: { tier: "intent", verbs: ["goto"] } };
    const w = buildWorldState([u], new TelemetryCache(), 1_000, 10_000);
    expect(w.units[0]!.tier).toEqual({ tier: "intent", verbs: ["goto"] });
  });

  test("preserves registry order", () => {
    const w = buildWorldState([unit("a", 1), unit("b", 2)], new TelemetryCache(), 1, 10_000);
    expect(w.units.map((u) => u.id)).toEqual(["a", "b"]);
  });
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/telemetryCache.test.ts src/worldSnapshot.test.ts`
Expected: FAIL — unresolved imports for both modules.

- [ ] **Step 3: Write the implementations**

`packages/runtime/src/telemetryCache.ts`:
```ts
// Live telemetry, keyed by MAVLink sysid.
//
// A plain class rather than a module singleton: tests construct one, the process
// constructs one. No hidden global state, and no clock — callers pass `nowMs`, which
// keeps every staleness decision reproducible.

import type { TelemetrySample } from "./telemetry.js";

export class TelemetryCache {
  readonly #samples = new Map<number, TelemetrySample>();

  /**
   * Store a sample. Out-of-order samples are discarded: UDP telemetry can arrive
   * reordered, and applying a stale one would move a unit backwards — feeding the
   * planner a position the vehicle has already left.
   */
  put(sysid: number, sample: TelemetrySample): void {
    const prev = this.#samples.get(sysid);
    if (prev && prev.receivedAt > sample.receivedAt) return;
    this.#samples.set(sysid, sample);
  }

  get(sysid: number): TelemetrySample | null {
    return this.#samples.get(sysid) ?? null;
  }

  /** The sample only if it is newer than `maxAgeMs`; otherwise null. */
  getFresh(sysid: number, nowMs: number, maxAgeMs: number): TelemetrySample | null {
    const s = this.#samples.get(sysid);
    if (!s) return null;
    return nowMs - s.receivedAt <= maxAgeMs ? s : null;
  }

  /** Milliseconds since the last sample for this sysid, or null if never seen. */
  ageOf(sysid: number, nowMs: number): number | null {
    const s = this.#samples.get(sysid);
    return s ? nowMs - s.receivedAt : null;
  }

  sysids(): number[] {
    return [...this.#samples.keys()];
  }

  clear(): void {
    this.#samples.clear();
  }
}
```

`packages/runtime/src/worldSnapshot.ts`:
```ts
// Registry + live telemetry → the WorldState value that plan() and check() consume.
//
// This is the seam between the I/O world and the pure one. Everything downstream of
// here is a pure function over this snapshot.

import type { Unit, WorldState } from "@scdrone/commands";
import type { UnitRecord } from "./registry.js";
import type { TelemetryCache } from "./telemetryCache.js";

/** Telemetry older than this is treated as absent. */
export const DEFAULT_STALE_MS = 10_000;

export function buildWorldState(
  units: readonly UnitRecord[],
  cache: TelemetryCache,
  nowMs: number,
  staleMs: number = DEFAULT_STALE_MS,
): WorldState {
  const out: Unit[] = units.map((u) => {
    const s = cache.getFresh(u.sysid, nowMs, staleMs);
    return {
      id: u.id,
      name: u.name,
      vehicleClass: u.vehicleClass,
      tier: u.tier,
      // A stale or missing sample yields a null position, which makes plan() fail with
      // `no_position: <id>` — an actionable message — rather than acting on a position
      // the vehicle has already left.
      position: s ? { lat: s.lat, lng: s.lng } : null,
      altRelM: s?.altRelM ?? 0,
      // Unknown battery reads as 0 so the reserve check errs toward asking a human,
      // never toward assuming a healthy pack.
      batteryPct: s?.batteryPct ?? 0,
      armed: s?.armed ?? false,
      lastTelemetryAt: s?.receivedAt ?? 0,
    };
  });
  return { units: out, nowMs };
}
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/telemetryCache.test.ts src/worldSnapshot.test.ts`
Expected: PASS — 9 + 6 = 15 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/telemetryCache.ts packages/runtime/src/telemetryCache.test.ts packages/runtime/src/worldSnapshot.ts packages/runtime/src/worldSnapshot.test.ts
git commit -m "feat(runtime): telemetry cache and world snapshot"
```

---

## Task 6: MQTT client

**Files:**
- Create: `packages/runtime/src/mqttClient.ts`
- Test: `packages/runtime/src/mqttClient.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/mqttClient.test.ts`:
```ts
import { describe, expect, test, vi } from "vitest";
import { createPublisher, type MqttLike } from "./mqttClient.js";

/** Minimal fake standing in for an mqtt.MqttClient. */
function fakeClient(opts: { failOn?: string } = {}): MqttLike & { sent: Array<[string, string]> } {
  const sent: Array<[string, string]> = [];
  return {
    sent,
    connected: true,
    publish(topic, payload, _o, cb) {
      if (opts.failOn && topic.includes(opts.failOn)) cb?.(new Error("broker refused"));
      else { sent.push([topic, payload]); cb?.(undefined); }
    },
    subscribe(_t, _o, cb) { cb?.(null, []); },
    on() { return this; },
    endAsync: async () => {},
  };
}

describe("createPublisher", () => {
  test("publishes JSON to the given topic", async () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    await pub.publishJson("gcs/commands/drone/1/goto", { lat: 45, lng: -75 });
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]![0]).toBe("gcs/commands/drone/1/goto");
    expect(JSON.parse(c.sent[0]![1])).toEqual({ lat: 45, lng: -75 });
  });

  test("rejects when the broker reports a publish error", async () => {
    const pub = createPublisher(fakeClient({ failOn: "goto" }));
    await expect(pub.publishJson("gcs/commands/drone/1/goto", {})).rejects.toThrow(/broker refused/);
  });

  test("rejects immediately when the client is disconnected", async () => {
    const c = fakeClient();
    c.connected = false;
    const pub = createPublisher(c);
    await expect(pub.publishJson("t", {})).rejects.toThrow(/mqtt_disconnected/);
  });

  test("reports connection state", () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    expect(pub.isConnected()).toBe(true);
    c.connected = false;
    expect(pub.isConnected()).toBe(false);
  });

  test("omits undefined fields from the payload", async () => {
    // The bridge branches on key presence, so an explicit `undefined` would be
    // serialised away anyway — assert it, so nobody later "fixes" it to null.
    const c = fakeClient();
    await createPublisher(c).publishJson("t", { lat: 45, alt: undefined });
    expect(JSON.parse(c.sent[0]![1])).toEqual({ lat: 45 });
  });

  test("publishes in the order called", async () => {
    const c = fakeClient();
    const pub = createPublisher(c);
    await pub.publishJson("a", { n: 1 });
    await pub.publishJson("b", { n: 2 });
    await pub.publishJson("c", { n: 3 });
    expect(c.sent.map(([t]) => t)).toEqual(["a", "b", "c"]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/mqttClient.test.ts`
Expected: FAIL — `Failed to resolve import "./mqttClient.js"`.

- [ ] **Step 3: Write the implementation**

`packages/runtime/src/mqttClient.ts`:
```ts
// MQTT publishing, wrapped so the rest of the runtime never touches the raw client.
//
// `MqttLike` is the slice of mqtt.MqttClient this package uses. Depending on the
// interface rather than the concrete client is what lets dispatch be tested against a
// fake broker with no network and no timing.

import mqtt from "mqtt";

export type MqttLike = {
  connected: boolean;
  publish(
    topic: string,
    payload: string,
    opts: { qos: 0 | 1 | 2 },
    cb?: (err?: Error) => void,
  ): void;
  subscribe(
    topic: string | string[],
    opts: { qos: 0 | 1 | 2 },
    cb?: (err: Error | null, granted?: unknown) => void,
  ): void;
  on(event: string, cb: (...args: never[]) => void): unknown;
  endAsync(): Promise<void>;
};

export type Publisher = {
  publishJson(topic: string, payload: unknown): Promise<void>;
  isConnected(): boolean;
};

export function createPublisher(client: MqttLike): Publisher {
  return {
    isConnected: () => client.connected,
    publishJson(topic, payload) {
      return new Promise<void>((resolve, reject) => {
        if (!client.connected) {
          reject(new Error(`mqtt_disconnected: cannot publish to ${topic}`));
          return;
        }
        client.publish(topic, JSON.stringify(payload), { qos: 0 }, (err) => {
          if (err) reject(new Error(`mqtt_publish_failed: ${topic}: ${err.message}`));
          else resolve();
        });
      });
    },
  };
}

/** Connect to a broker. Resolves once connected, rejects if the first attempt fails. */
export function connect(url: string, clientId: string): Promise<MqttLike> {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(url, { clientId, reconnectPeriod: 2_000, connectTimeout: 8_000 });
    const onError = (err: Error) => {
      c.removeListener("connect", onConnect);
      reject(new Error(`mqtt_connect_failed: ${url}: ${err.message}`));
    };
    const onConnect = () => {
      c.removeListener("error", onError);
      resolve(c as unknown as MqttLike);
    };
    c.once("connect", onConnect);
    c.once("error", onError);
  });
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/mqttClient.test.ts`
Expected: PASS — 6 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/mqttClient.ts packages/runtime/src/mqttClient.test.ts
git commit -m "feat(runtime): MQTT publisher with an injectable client interface"
```

---

## Task 7: `dispatch()` — the I/O half

**Files:**
- Create: `packages/runtime/src/dispatch.ts`
- Test: `packages/runtime/src/dispatch.test.ts`

**This is the counterpart to Plan 1's `plan()`, and where the capability-tier branch lives.**

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/dispatch.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { dispatch } from "./dispatch.js";
import type { Publisher } from "./mqttClient.js";
import type { UnitRecord } from "./registry.js";
import type { Command, UnitTarget } from "@scdrone/commands";

function recorder(opts: { failOn?: string } = {}) {
  const sent: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const pub: Publisher = {
    isConnected: () => true,
    async publishJson(topic, payload) {
      if (opts.failOn && topic.includes(opts.failOn)) throw new Error("broker refused");
      sent.push({ topic, payload: payload as Record<string, unknown> });
    },
  };
  return { pub, sent };
}

const wp = (id: string, sysid: number): UnitRecord => ({
  id, name: `U${sysid}`, vehicleClass: "multicopter", tier: { tier: "waypoint" }, sysid,
});
const intent = (id: string, sysid: number, verbs: string[]): UnitRecord => ({
  id, name: `I${sysid}`, vehicleClass: "multicopter", tier: { tier: "intent", verbs }, sysid,
});

const target = (unitId: string, lat: number | null, alt: number | null = null): UnitTarget => ({
  unitId, at: lat == null ? null : { lat, lng: -75 }, altRelM: alt, facingDeg: null,
});

const CFG = { commandPrefix: "gcs/commands" };
const GOTO: Command = { verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } };

describe("waypoint tier", () => {
  test("publishes one goto per target", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(sent.map((s) => s.topic)).toEqual([
      "gcs/commands/drone/1/goto",
      "gcs/commands/drone/2/goto",
    ]);
  });

  test("carries coordinates and altitude into the payload", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45, 30)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).toMatchObject({ lat: 45, lng: -75, alt_rel_m: 30 });
  });

  test("omits altitude when the target leaves it unchanged", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45, null)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).not.toHaveProperty("alt_rel_m");
  });

  test("sends yaw when the target specifies a facing", async () => {
    const { pub, sent } = recorder();
    const t: UnitTarget = { unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: 90 };
    await dispatch(GOTO, [t], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.payload).toMatchObject({ yaw_deg: 90 });
  });

  test("routes takeoff to the takeoff topic, not goto", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "takeoff", units: ["a"], alt: 20 };
    await dispatch(cmd, [target("a", 45, 20)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/takeoff");
    expect(sent[0]!.payload).toMatchObject({ alt_rel_m: 20 });
  });

  test("routes land to a mode change", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "land", units: ["a"] };
    await dispatch(cmd, [target("a", 45, 0)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/mode");
    expect(sent[0]!.payload).toMatchObject({ mode: "LAND" });
  });

  test("routes halt to a BRAKE mode change", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "halt", units: ["a"] };
    await dispatch(cmd, [target("a", 45)], [wp("a", 1)], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/mode");
    expect(sent[0]!.payload).toMatchObject({ mode: "BRAKE" });
  });

  test("publishes nothing for a target with no destination", async () => {
    const { pub, sent } = recorder();
    const cmd: Command = { verb: "look_at", units: ["a"], at: { lat: 45, lng: -75 } };
    await dispatch(cmd, [target("a", null)], [wp("a", 1)], pub, CFG);
    expect(sent).toHaveLength(0);
  });
});

describe("intent tier", () => {
  test("passes the command through untouched when the unit accepts the verb", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45)], [intent("a", 1, ["goto"])], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/intent");
    expect(sent[0]!.payload).toMatchObject({ verb: "goto" });
    // The whole point: no resolved coordinates on the wire for an intent unit.
    expect(sent[0]!.payload).not.toHaveProperty("alt_rel_m");
  });

  test("does not leak the unit list to the vehicle", async () => {
    // The topic already addresses this aircraft, and scdrone's internal UUIDs mean
    // nothing to it. Including `units` would hand every airframe the ids of its peers.
    const { pub, sent } = recorder();
    const multi: Command = { verb: "goto", units: ["a", "b", "c"], at: { lat: 45, lng: -75 } };
    await dispatch(multi, [target("a", 45)], [intent("a", 1, ["goto"])], pub, CFG);
    expect(sent[0]!.payload).not.toHaveProperty("units");
  });

  test("falls back to resolved waypoints when the unit does not accept the verb", async () => {
    const { pub, sent } = recorder();
    await dispatch(GOTO, [target("a", 45)], [intent("a", 1, ["orbit"])], pub, CFG);
    expect(sent[0]!.topic).toBe("gcs/commands/drone/1/goto");
    expect(sent[0]!.payload).toMatchObject({ lat: 45 });
  });
});

describe("results and failures", () => {
  test("reports one result per unit with its topic", async () => {
    const { pub } = recorder();
    const r = await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(r.published).toHaveLength(2);
    expect(r.failed).toHaveLength(0);
    expect(r.published[0]).toMatchObject({ unitId: "a", topic: "gcs/commands/drone/1/goto" });
  });

  test("a failed publish is recorded without aborting the rest", async () => {
    // One unreachable vehicle must not ground the whole group.
    const { pub } = recorder({ failOn: "/1/" });
    const r = await dispatch(GOTO, [target("a", 45), target("b", 46)], [wp("a", 1), wp("b", 2)], pub, CFG);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]!.unitId).toBe("a");
    expect(r.published).toHaveLength(1);
    expect(r.published[0]!.unitId).toBe("b");
  });

  test("throws when a target names a unit absent from the registry", async () => {
    const { pub } = recorder();
    await expect(dispatch(GOTO, [target("ghost", 45)], [wp("a", 1)], pub, CFG)).rejects.toThrow(
      /unregistered_unit: ghost/,
    );
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/dispatch.test.ts`
Expected: FAIL — `Failed to resolve import "./dispatch.js"`.

- [ ] **Step 3: Write the implementation**

`packages/runtime/src/dispatch.ts`:
```ts
// dispatch() — the I/O half of execution, counterpart to plan().
//
// plan() answered "where should each unit go". dispatch() answers "how do I tell them",
// and it is where the capability-tier branch lives:
//
//   intent-tier unit accepting this verb  → publish the Command as-is; the unit's own
//                                           edge AI resolves it
//   everything else                       → publish the resolved waypoint
//
// Every v1 unit is waypoint-tier, so the intent branch is nearly dead code today. It
// exists now because the command stays intent-shaped on the wire, which makes a future
// tier-1 vehicle a new branch rather than a new protocol.

import type { Command, UnitTarget } from "@scdrone/commands";
import type { Publisher } from "./mqttClient.js";
import { commandTopic, type UnitRecord } from "./registry.js";

export type DispatchConfig = { commandPrefix: string };

export type DispatchResult = {
  published: Array<{ unitId: string; topic: string }>;
  failed: Array<{ unitId: string; topic: string; error: string }>;
};

/** ArduPilot flight modes used to express verbs that are mode changes, not positions. */
const MODE_FOR_VERB: Partial<Record<Command["verb"], string>> = {
  land: "LAND",
  halt: "BRAKE",
};

export async function dispatch(
  command: Command,
  targets: readonly UnitTarget[],
  units: readonly UnitRecord[],
  publisher: Publisher,
  config: DispatchConfig,
): Promise<DispatchResult> {
  const byId = new Map(units.map((u) => [u.id, u]));
  const result: DispatchResult = { published: [], failed: [] };

  for (const t of targets) {
    const unit = byId.get(t.unitId);
    if (!unit) throw new Error(`unregistered_unit: ${t.unitId} has no registry entry`);

    const plan = payloadFor(command, t, unit, config);
    // A verb that neither moves the unit nor changes its mode (look_at on a
    // waypoint-tier vehicle) has nothing to send. Not an error — just no traffic.
    if (!plan) continue;

    try {
      await publisher.publishJson(plan.topic, plan.payload);
      result.published.push({ unitId: t.unitId, topic: plan.topic });
    } catch (err) {
      result.failed.push({
        unitId: t.unitId,
        topic: plan.topic,
        // One unreachable vehicle must not ground the rest of the group.
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

function payloadFor(
  command: Command,
  t: UnitTarget,
  unit: UnitRecord,
  config: DispatchConfig,
): { topic: string; payload: Record<string, unknown> } | null {
  // ── Tier branch ──
  if (unit.tier.tier === "intent" && unit.tier.verbs.includes(command.verb)) {
    // Published as-is so the unit's own edge AI resolves it — no coordinates on the
    // wire. `units` is dropped deliberately: the topic already addresses this aircraft,
    // and forwarding the list would hand every airframe the internal ids of its peers.
    //
    // Destructure it away rather than assigning `undefined`. A spread with an
    // undefined-valued key leaves that key present on the object — `JSON.stringify`
    // would drop it on the wire, but anything inspecting the payload before
    // serialisation still sees it.
    const { units: _units, ...rest } = command;
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "intent"),
      payload: rest,
    };
  }

  const mode = MODE_FOR_VERB[command.verb];
  if (mode) {
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "mode"),
      payload: { mode },
    };
  }

  if (command.verb === "takeoff") {
    return {
      topic: commandTopic(config.commandPrefix, unit.sysid, "takeoff"),
      payload: { alt_rel_m: t.altRelM ?? command.alt },
    };
  }

  if (!t.at) return null;

  const payload: Record<string, unknown> = { lat: t.at.lat, lng: t.at.lng };
  if (t.altRelM != null) payload.alt_rel_m = t.altRelM;
  if (t.facingDeg != null) payload.yaw_deg = t.facingDeg;

  return { topic: commandTopic(config.commandPrefix, unit.sysid, "goto"), payload };
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/dispatch.test.ts`
Expected: PASS — 14 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/dispatch.ts packages/runtime/src/dispatch.test.ts
git commit -m "feat(runtime): dispatch() with the capability-tier branch"
```

---

## Task 8: Runtime barrel and order log

**Files:**
- Create: `packages/runtime/src/orders.ts`
- Create: `packages/runtime/src/index.ts`
- Test: `packages/runtime/src/orders.test.ts`

- [ ] **Step 1: Write the failing test**

`packages/runtime/src/orders.test.ts`:
```ts
import { describe, expect, test } from "vitest";
import { orderLogRow } from "./orders.js";
import type { Order, Verdict } from "@scdrone/commands";

const order: Order = {
  id: "o1",
  command: { verb: "goto", units: ["a"], at: { lat: 45, lng: -75 } },
  issuedBy: { kind: "pilot" },
  issuedAt: 1_000,
};

describe("orderLogRow", () => {
  test("records a passing order with its targets", () => {
    const v: Verdict = { kind: "pass", targets: [{ unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: null }] };
    const row = orderLogRow(order, v, true);
    expect(row.verdict).toBe("pass");
    expect(row.dispatched).toBe(true);
    expect(row.targets).toHaveLength(1);
    expect(row.violations).toEqual([]);
  });

  test("records a violation with its reasons and no dispatch", () => {
    const v: Verdict = { kind: "violate", violations: [{ rule: "geofence", message: "too far" }] };
    const row = orderLogRow(order, v, false);
    expect(row.verdict).toBe("violate");
    expect(row.dispatched).toBe(false);
    expect(row.violations).toEqual([{ rule: "geofence", message: "too far" }]);
    expect(row.targets).toEqual([]);
  });

  test("records an exceeds-authority order with reasons AND targets", () => {
    // Both matter: the reasons explain the hold, the targets are what a human is
    // being asked to approve.
    const v: Verdict = {
      kind: "exceeds-authority",
      reasons: [{ rule: "battery_reserve", message: "a at 15%" }],
      targets: [{ unitId: "a", at: { lat: 45, lng: -75 }, altRelM: null, facingDeg: null }],
    };
    const row = orderLogRow(order, v, false);
    expect(row.verdict).toBe("exceeds-authority");
    expect(row.violations).toHaveLength(1);
    expect(row.targets).toHaveLength(1);
    expect(row.dispatched).toBe(false);
  });

  test("carries the issuer through verbatim", () => {
    const agentOrder: Order = { ...order, issuedBy: { kind: "agent", agentId: "ag1" } };
    const row = orderLogRow(agentOrder, { kind: "violate", violations: [] }, false);
    expect(row.issuedBy).toEqual({ kind: "agent", agentId: "ag1" });
  });

  test("carries the command through verbatim", () => {
    const row = orderLogRow(order, { kind: "violate", violations: [] }, false);
    expect(row.command).toEqual(order.command);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run src/orders.test.ts`
Expected: FAIL — `Failed to resolve import "./orders.js"`.

- [ ] **Step 3: Write the implementations**

`packages/runtime/src/orders.ts`:
```ts
// The order audit log.
//
// Non-negotiable for supervise-by-exception: it records what was approved, what
// auto-passed, and what each agent actually did. It is also the primary tool for
// answering "why did it do that" after the fact.
//
// Row construction is a pure function so it is testable without a database;
// `writeOrder` is the only part that does I/O.

import type { Pool } from "pg";
import type { Issuer, Order, UnitTarget, Verdict, Violation } from "@scdrone/commands";

export type OrderRow = {
  command: Order["command"];
  issuedBy: Issuer;
  verdict: Verdict["kind"];
  violations: Violation[];
  targets: UnitTarget[];
  dispatched: boolean;
};

export function orderLogRow(order: Order, verdict: Verdict, dispatched: boolean): OrderRow {
  const violations =
    verdict.kind === "violate" ? verdict.violations
    : verdict.kind === "exceeds-authority" ? verdict.reasons
    : [];
  const targets = verdict.kind === "violate" ? [] : verdict.targets;

  return {
    command: order.command,
    issuedBy: order.issuedBy,
    verdict: verdict.kind,
    violations,
    targets,
    dispatched,
  };
}

export async function writeOrder(pool: Pool, row: OrderRow): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO orders (command, issued_by, verdict, violations, targets, dispatched)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      JSON.stringify(row.command),
      JSON.stringify(row.issuedBy),
      row.verdict,
      JSON.stringify(row.violations),
      JSON.stringify(row.targets),
      row.dispatched,
    ],
  );
  return rows[0]!.id;
}
```

`packages/runtime/src/index.ts`:
```ts
// The public surface of @scdrone/runtime — everything that touches the world.
//
// The split from @scdrone/commands is the point: that package is pure and has zero
// dependencies; this one owns MQTT, Postgres, and the clock.

export { readConfig, type Config } from "./config.js";
export { getPool, closePool } from "./db.js";
export { parseTelemetry, type TelemetrySample } from "./telemetry.js";
export { TelemetryCache } from "./telemetryCache.js";
export { buildWorldState, DEFAULT_STALE_MS } from "./worldSnapshot.js";
export {
  commandTopic,
  loadUnits,
  rowToUnitRecord,
  telemetryTopic,
  type UnitRecord,
  type UnitRow,
} from "./registry.js";
export { connect, createPublisher, type MqttLike, type Publisher } from "./mqttClient.js";
export { dispatch, type DispatchConfig, type DispatchResult } from "./dispatch.js";
export { orderLogRow, writeOrder, type OrderRow } from "./orders.js";
```

- [ ] **Step 4: Run the full runtime suite**

Run: `cd ~/Projects/scdrone/packages/runtime && npx vitest run`
Expected: PASS — 66 tests (11 telemetry + 7 config + 8 registry + 9 cache + 6 snapshot + 6 mqtt + 14 dispatch + 5 orders).

- [ ] **Step 5: Verify types and the whole workspace**

Run: `cd ~/Projects/scdrone && npm run typecheck && npm test`
Expected: typecheck exits 0; suite reports 154 (commands) + 66 (runtime) = **220 tests passing**.

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/runtime/src/orders.ts packages/runtime/src/orders.test.ts packages/runtime/src/index.ts
git commit -m "feat(runtime): order audit log and public barrel"
```

---

## Task 9: Port the MAVLink bridge

**Files:**
- Create: `packages/bridge/package.json`
- Create: `packages/bridge/src/bridge.js`
- Create: `packages/bridge/src/mavlink-sitl-telemetry.js`
- Create: `packages/bridge/README.md`

**Read the porting constraint at the top of this plan before starting.**

- [ ] **Step 1: Create the package manifest**

`packages/bridge/package.json`:
```json
{
  "name": "@scdrone/bridge",
  "version": "0.0.0",
  "private": true,
  "type": "commonjs",
  "main": "./src/bridge.js",
  "scripts": {
    "start": "node src/bridge.js"
  },
  "dependencies": {
    "mqtt": "^5.10.1",
    "node-mavlink": "^2.3.0"
  }
}
```

`mavlink-mappings` is deliberately absent — it arrives transitively via `node-mavlink`
(resolved 1.0.21-20250824-1 in FLAI), and pinning it directly risks a version skew
against whatever `node-mavlink` expects.

The bridge is CommonJS while every other package is ESM. That is deliberate: it is a
near-verbatim port of a working CommonJS script, and converting the module system would
mean touching every line of a file whose value is that it is battle-tested.

These versions match what FLAI runs today (`node-mavlink` ^2.3.0), so the ported bridge
meets the API it was written against.

- [ ] **Step 2: Copy the bridge verbatim**

```bash
mkdir -p ~/Projects/scdrone/packages/bridge/src
cp ~/Projects/FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js \
   ~/Projects/scdrone/packages/bridge/src/bridge.js
cp ~/Projects/FLAI_GCS_Version/frontend/scripts/mavlink-sitl-telemetry.js \
   ~/Projects/scdrone/packages/bridge/src/mavlink-sitl-telemetry.js
wc -l ~/Projects/scdrone/packages/bridge/src/*.js
```
Expected: 1691 lines for `bridge.js`, 219 for `mavlink-sitl-telemetry.js`.

`bridge.js` line 90 does `require("./mavlink-sitl-telemetry.js")` for `sendMavlinkV2Outbound`.
Without it the module fails to load. That sibling has no further local dependencies (only
`dgram`, `stream`, `node-mavlink`), so copying it does not cascade.

- [ ] **Step 3: Make exactly these adaptations, and no others**

**(a) Remove the direct database writes.** FLAI's bridge writes telemetry straight to
Postgres. In scdrone the runtime owns the database, and the bridge is a pure protocol
translator.

Find the `getDeviceStore` function and the `dbWriteTelemetry` function, and replace the
body of `dbWriteTelemetry` with a no-op:

```js
/** scdrone: the bridge is a pure protocol translator. Persistence belongs to
 *  @scdrone/runtime, which subscribes to the same telemetry topics. */
function dbWriteTelemetry(topic, payload) {
  // intentionally empty
}
```

Leave `getDeviceStore` in place but never called — removing it would ripple. If the
linter or Node complains about it being unused, leave it; this is a port.

Leave the `DB_URL` and `DB_WRITES_ENABLED` constant declarations exactly where they are.
They become unused once `dbWriteTelemetry` is a no-op; that is fine and expected. Deleting
them would mean touching the surrounding lines for no behavioural gain, and this file's
value is that it is unmodified.

Verify the change landed and nothing else did:
```bash
cd ~/Projects/scdrone
diff <(sed 's/[[:space:]]*$//' ~/Projects/FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js) \
     <(sed 's/[[:space:]]*$//' packages/bridge/src/bridge.js) | head -60
```
Expected: only the three edits above — the header comment, the `MQTT_URL` default, and the
`dbWriteTelemetry` body. Report the diff. If anything else appears, revert and redo.

**(b) Default the broker URL to scdrone's port.** Find:
```js
const MQTT_URL = process.env.MQTT_BROKER_URL || process.env.MQTT_URL || "mqtt://127.0.0.1:1883";
```
Replace with:
```js
const MQTT_URL = process.env.MQTT_BROKER_URL || process.env.MQTT_URL || "mqtt://127.0.0.1:1884";
```

**(c) Update the header comment.** Replace the first line of the file's opening block
comment with a line noting the provenance:
```js
/**
 * MAVLink ↔ MQTT bridge. Ported near-verbatim from FLAI_GCS_Version.
 *
 * The timing constants and command sequences in this file are empirically derived from
 * real ArduPilot behaviour — Copter rejecting DO_REPOSITION, position-target repeat
 * bursts, mode-settling delays, arm-wait races, takeoff cooldowns. They are not style.
 * Do not tune or simplify them without SITL evidence.
 *
```
(keep the rest of the original comment block intact)

**Do NOT:** rename variables, restructure functions, change any timing constant, convert
to ESM, add TypeScript, or "simplify" any sequence.

- [ ] **Step 4: Verify it parses and starts**

Run:
```bash
cd ~/Projects/scdrone && npm install
node --check packages/bridge/src/bridge.js && echo "PASS: bridge parses"
```
Expected: `PASS: bridge parses`.

Then start it against the running broker and confirm it connects and subscribes:
```bash
cd ~/Projects/scdrone
timeout 8 env MQTT_URL=mqtt://127.0.0.1:1884 MAVLINK_UDP_PORT=14550 \
  node packages/bridge/src/bridge.js 2>&1 | head -25
```
Expected: startup lines including the MQTT connection and a subscribe to
`gcs/commands/drone/+/goto` and siblings. It will report no vehicles — SITL is not
running yet. That is correct at this stage.

Report the actual startup output.

- [ ] **Step 5: Write the README**

`packages/bridge/README.md`:
```markdown
# @scdrone/bridge

MAVLink ↔ MQTT translator. UDP :14550 ↔ MQTT.

- **Telemetry:** MAVLink → JSON on `telemetry/drone/<sysid>`
- **Commands:** JSON on `gcs/commands/drone/<sysid>/{goto,arm,mode,takeoff}` → MAVLink

Ported near-verbatim from FLAI_GCS_Version. The timing constants and command sequences
are empirically derived from real ArduPilot behaviour and must not be tuned without SITL
evidence. See the file header for the specific behaviours they work around.

## Run

    MQTT_URL=mqtt://127.0.0.1:1884 node src/bridge.js

## Against SITL

    sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550
```

- [ ] **Step 6: Commit**

```bash
cd ~/Projects/scdrone
git add packages/bridge package-lock.json
git commit -m "feat(bridge): port the MAVLink-MQTT bridge from FLAI"
```

---

## Task 10: Web app and the command endpoint

**Files:**
- Create: `apps/web/package.json`, `apps/web/tsconfig.json`, `apps/web/next.config.ts`
- Create: `apps/web/app/layout.tsx`, `apps/web/app/page.tsx`
- Create: `apps/web/app/api/command/route.ts`
- Create: `apps/web/src/runtime.ts`

- [ ] **Step 1: Create the Next.js app**

`apps/web/package.json`:
```json
{
  "name": "@scdrone/web",
  "version": "0.0.0",
  "private": true,
  "scripts": {
    "dev": "next dev -p 3210",
    "build": "next build",
    "start": "next start -p 3210",
    "typecheck": "tsc --noEmit"
  },
  "dependencies": {
    "@scdrone/commands": "*",
    "@scdrone/runtime": "*",
    "next": "^15.1.3",
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@types/node": "^22.10.2",
    "@types/react": "^19.0.2",
    "typescript": "^5.7.2"
  }
}
```

Port 3210 avoids colliding with a FLAI dev server on 3000/3111.

`apps/web/tsconfig.json`:
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["ES2022", "DOM", "DOM.Iterable"],
    "module": "ESNext",
    "moduleResolution": "bundler",
    "strict": true,
    "noEmit": true,
    "jsx": "preserve",
    "esModuleInterop": true,
    "skipLibCheck": true,
    "incremental": true,
    "resolveJsonModule": true,
    "isolatedModules": true,
    "plugins": [{ "name": "next" }],
    "paths": { "@/*": ["./*"] }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
```

`apps/web/next.config.ts`:
```ts
import type { NextConfig } from "next";

const config: NextConfig = {
  // The workspace packages ship TypeScript sources, not built JS.
  transpilePackages: ["@scdrone/commands", "@scdrone/runtime"],
  experimental: {
    // Those packages' internal imports carry `.js` extensions that actually resolve to
    // `.ts` files — required by `verbatimModuleSyntax`, and handled transparently by
    // tsc's "bundler" resolution. Webpack's resolver does not do this even under
    // transpilePackages, so without this alias the build fails on `./geodesy.js`.
    extensionAlias: { ".js": [".ts", ".tsx", ".js"] },
  },
};

export default config;
```

`apps/web/app/layout.tsx`:
```tsx
export const metadata = { title: "scdrone" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, background: "#0A0A0B", color: "#E8E6E1", fontFamily: "system-ui" }}>
        {children}
      </body>
    </html>
  );
}
```

`apps/web/app/page.tsx`:
```tsx
export default function Home() {
  return (
    <main style={{ padding: 32, maxWidth: 640 }}>
      <h1 style={{ fontSize: 20, letterSpacing: "-0.01em" }}>scdrone</h1>
      <p style={{ color: "#8A8F94", lineHeight: 1.6 }}>
        No map yet — that lands in Plan 3. Commands go to{" "}
        <code style={{ color: "#E8A33D" }}>POST /api/command</code>.
      </p>
    </main>
  );
}
```

- [ ] **Step 2: Write the runtime singleton**

`apps/web/src/runtime.ts`:
```ts
// One MQTT connection and one telemetry cache per server process, created lazily.
//
// Next.js route handlers are request-scoped; the MQTT subscription is not. Holding it
// on a module singleton keeps a single subscription alive across requests instead of
// reconnecting on every call.

import {
  TelemetryCache, buildWorldState, connect, createPublisher, getPool, loadUnits,
  parseTelemetry, readConfig,
  type Config, type MqttLike, type Publisher, type UnitRecord,
} from "@scdrone/runtime";

type Runtime = {
  config: Config;
  publisher: Publisher;
  cache: TelemetryCache;
  units: () => Promise<UnitRecord[]>;
  world: () => Promise<ReturnType<typeof buildWorldState>>;
};

let started: Promise<Runtime> | null = null;

async function start(): Promise<Runtime> {
  const config = readConfig();
  const pool = getPool(config.databaseUrl);
  const cache = new TelemetryCache();

  const client: MqttLike = await connect(config.mqttUrl, `scdrone-web-${process.pid}`);
  client.subscribe(`${config.telemetryPrefix}/+`, { qos: 0 }, (err) => {
    if (err) console.error("[runtime] telemetry subscribe failed:", err.message);
  });
  client.on("message", ((topic: string, payload: Buffer) => {
    const sysid = Number(topic.split("/").pop());
    if (!Number.isInteger(sysid)) return;
    const sample = parseTelemetry(payload.toString(), Date.now());
    if (sample) cache.put(sysid, sample);
  }) as never);

  const units = () => loadUnits(pool);

  return {
    config,
    publisher: createPublisher(client),
    cache,
    units,
    world: async () => buildWorldState(await units(), cache, Date.now()),
  };
}

/** Named `getRuntime`, not `runtime`: Next.js route segments reserve `runtime` as a
 *  config export, and a route importing this would shadow it. */
export function getRuntime(): Promise<Runtime> {
  if (!started) started = start();
  return started;
}
```

- [ ] **Step 3: Write the command endpoint**

`apps/web/app/api/command/route.ts`:
```ts
// POST /api/command — the single entry point through which every order passes.
//
// The sequence is the architecture in miniature: parse → snapshot → check → dispatch →
// log. There is exactly one of these, which is what makes a second execution pipeline
// structurally impossible rather than merely discouraged.

import { check, parseToolCall, type Command, type Order } from "@scdrone/commands";
import { dispatch, getPool, orderLogRow, readConfig, writeOrder } from "@scdrone/runtime";
import { getRuntime } from "@/src/runtime";

// Next.js reads these two exported names specifically. `runtime` is why the import
// above is aliased to `getRuntime` — the route segment config owns that identifier.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Body = {
  /** Either a full Command… */
  command?: Command;
  /** …or a model-style tool call, which is parsed into one. */
  tool?: { name: string; args: Record<string, unknown> };
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "Content-Type": "application/json" },
  });

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  let command: Command;
  try {
    if (body.tool) command = parseToolCall(body.tool.name, body.tool.args);
    else if (body.command) command = body.command;
    else return json({ error: "missing_command", detail: "send `command` or `tool`" }, 400);
  } catch (err) {
    // A malformed tool call comes back as a readable message, because the caller is
    // often a language model that can correct itself from it.
    return json({ error: "bad_tool_call", detail: String(err instanceof Error ? err.message : err) }, 400);
  }

  const rt = await getRuntime();
  const world = await rt.world();

  const order: Order = {
    id: crypto.randomUUID(),
    command,
    issuedBy: { kind: "pilot" },
    issuedAt: Date.now(),
  };

  const verdict = check(order, rt.config.envelope, world);

  let dispatched = false;
  let result = null;
  if (verdict.kind === "pass") {
    result = await dispatch(command, verdict.targets, await rt.units(), rt.publisher, {
      commandPrefix: rt.config.commandPrefix,
    });
    dispatched = result.published.length > 0;
  }

  const pool = getPool(readConfig().databaseUrl);
  const orderId = await writeOrder(pool, orderLogRow(order, verdict, dispatched));

  return json({
    order_id: orderId,
    verdict: verdict.kind,
    ...(verdict.kind === "violate" ? { violations: verdict.violations } : {}),
    ...(verdict.kind === "exceeds-authority" ? { reasons: verdict.reasons } : {}),
    ...(result ? { published: result.published, failed: result.failed } : {}),
  }, verdict.kind === "pass" ? 200 : 422);
}

/** GET /api/command — the current world, for eyeballing what the planner sees. */
export async function GET() {
  const rt = await getRuntime();
  const world = await rt.world();
  return json({
    now: world.nowMs,
    units: world.units.map((u) => ({
      id: u.id, name: u.name, position: u.position,
      alt_rel_m: u.altRelM, battery_pct: u.batteryPct, armed: u.armed,
      telemetry_age_ms: u.lastTelemetryAt ? world.nowMs - u.lastTelemetryAt : null,
    })),
  });
}
```

- [ ] **Step 4: Verify the app builds and the endpoint answers**

Run:
```bash
cd ~/Projects/scdrone && npm install && npm run typecheck
```
Expected: exit 0.

Then, with `docker compose up -d` running, start the dev server and probe it:
```bash
cd ~/Projects/scdrone
cp .env.example apps/web/.env.local
(cd apps/web && npm run dev > /tmp/scdrone-web.log 2>&1 &)
sleep 12
curl -s http://127.0.0.1:3210/api/command | head -30
```
Expected: JSON listing `SITL-1` and `SITL-2` with `position: null` and
`telemetry_age_ms: null` — correct, since no SITL is running yet.

Then verify the envelope rejects an illegal order end to end:
```bash
curl -s -X POST http://127.0.0.1:3210/api/command \
  -H 'Content-Type: application/json' \
  -d '{"tool":{"name":"takeoff","args":{"units":["<paste SITL-1 uuid>"],"alt":900}}}'
```
Expected: HTTP 422 and `"verdict":"violate"`.

**With no SITL running the violation will be `unplannable: no_position`, not
`alt_ceiling`** — and that is correct. `check()` runs `plan()` first, so a unit with no
telemetry fails at planning before any envelope rule is evaluated. The effect is that
you cannot command an aircraft you cannot see: if telemetry is dead the vehicle may be
lost, crashed, or compromised, and refusing outright beats reasoning about its altitude.

The `alt_ceiling` rule is exercised once telemetry is flowing — stage 2 of the SITL
smoke test in Task 11 asserts it there, which is the only place it can be tested
honestly end to end.

Report both actual responses. Kill the dev server when done.

- [ ] **Step 5: Commit**

```bash
cd ~/Projects/scdrone
git add apps/web package-lock.json
git commit -m "feat(web): POST /api/command — check, dispatch, log"
```

---

## Task 11: SITL end-to-end smoke test

**Files:**
- Create: `scripts/sitl-smoke.mjs`
- Create: `scripts/dev-up.sh`

**This task proves the whole chain. It requires ArduPilot SITL.**

First check whether SITL is available:
```bash
ls ~/Projects/ardupilot/Tools/autotest/sim_vehicle.py 2>/dev/null && echo "SITL PRESENT" || echo "SITL ABSENT"
```
If absent, report that and implement the script anyway — it is the acceptance test for
this plan and must exist even if it cannot run here.

- [ ] **Step 1: Write the dev launcher**

`scripts/dev-up.sh`:
```bash
#!/usr/bin/env bash
# Bring up everything scdrone needs, in order. Idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "▶ docker services"
docker compose up -d
until docker compose exec -T postgres pg_isready -U scdrone >/dev/null 2>&1; do
  sleep 1
done
echo "  postgres ready"

echo "▶ bridge"
if pgrep -f "packages/bridge/src/bridge.js" >/dev/null; then
  echo "  already running"
else
  MQTT_URL=${MQTT_URL:-mqtt://127.0.0.1:1884} \
  MAVLINK_UDP_PORT=${MAVLINK_UDP_PORT:-14550} \
    nohup node packages/bridge/src/bridge.js > /tmp/scdrone-bridge.log 2>&1 &
  sleep 2
  echo "  started (log: /tmp/scdrone-bridge.log)"
fi

echo "▶ web"
if pgrep -f "next dev -p 3210" >/dev/null; then
  echo "  already running"
else
  (cd apps/web && nohup npm run dev > /tmp/scdrone-web.log 2>&1 &)
  sleep 10
  echo "  started (log: /tmp/scdrone-web.log)"
fi

echo
echo "ready → http://127.0.0.1:3210/api/command"
echo "SITL  → sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550"
```

Make it executable: `chmod +x scripts/dev-up.sh`

- [ ] **Step 2: Write the smoke test**

`scripts/sitl-smoke.mjs`:
```js
// End-to-end acceptance test for Plan 2.
//
// Requires: docker compose up, the bridge running, the web app running, and ArduPilot
// SITL connected on udp:127.0.0.1:14550.
//
//   sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550
//
// Proves the whole chain: HTTP → envelope → dispatch → MQTT → MAVLink → vehicle moves.

const API = process.env.SCDRONE_API || "http://127.0.0.1:3210/api/command";
const TIMEOUT_MS = 120_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function world() {
  const r = await fetch(API);
  if (!r.ok) throw new Error(`GET ${API} → ${r.status}`);
  return r.json();
}

async function send(tool, args) {
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tool: { name: tool, args } }),
  });
  return { status: r.status, body: await r.json() };
}

/** Metres between two lat/lngs. */
function metres(a, b) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function waitFor(label, predicate, timeoutMs = 60_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const w = await world();
    if (predicate(w)) { console.log(`  ✓ ${label}`); return w; }
    await sleep(2000);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

const fail = (msg) => { console.error(`\n✗ ${msg}`); process.exit(1); };

(async () => {
  console.log("scdrone SITL smoke test\n");

  console.log("1. telemetry is flowing");
  const w0 = await waitFor("a unit reports a position", (w) => w.units.some((u) => u.position), 45_000)
    .catch(() => fail("no telemetry — is SITL running and connected to udp:127.0.0.1:14550?"));
  const unit = w0.units.find((u) => u.position);
  console.log(`   unit ${unit.name} at ${unit.position.lat.toFixed(6)}, ${unit.position.lng.toFixed(6)}`);
  const home = unit.position;

  console.log("\n2. the envelope refuses an illegal altitude");
  const bad = await send("takeoff", { units: [unit.id], alt: 900 });
  if (bad.status !== 422 || bad.body.verdict !== "violate") {
    fail(`expected 422/violate, got ${bad.status}/${bad.body.verdict}`);
  }
  console.log(`   ✓ refused: ${bad.body.violations[0].message}`);

  console.log("\n3. takeoff to 20 m");
  const t = await send("takeoff", { units: [unit.id], alt: 20 });
  if (t.body.verdict !== "pass") fail(`takeoff rejected: ${JSON.stringify(t.body)}`);
  await waitFor("airborne above 15 m",
    (w) => (w.units.find((u) => u.id === unit.id)?.alt_rel_m ?? 0) > 15, 90_000);

  console.log("\n4. goto 60 m north");
  const dest = { lat: home.lat + 0.00054, lng: home.lng };
  const g = await send("goto", { units: [unit.id], lat: dest.lat, lng: dest.lng, alt: 20 });
  if (g.body.verdict !== "pass") fail(`goto rejected: ${JSON.stringify(g.body)}`);
  await waitFor("arrived within 10 m of the destination", (w) => {
    const u = w.units.find((x) => x.id === unit.id);
    return u?.position && metres(u.position, dest) < 10;
  }, 90_000);

  console.log("\n5. land");
  const l = await send("land", { units: [unit.id] });
  if (l.body.verdict !== "pass") fail(`land rejected: ${JSON.stringify(l.body)}`);
  await waitFor("on the ground below 1 m",
    (w) => (w.units.find((u) => u.id === unit.id)?.alt_rel_m ?? 99) < 1, 90_000);

  console.log("\n✓ PASS — HTTP → envelope → dispatch → MQTT → MAVLink → vehicle");
})().catch((err) => fail(err.message));
```

- [ ] **Step 3: Run it if SITL is available**

If SITL is present:
```bash
cd ~/Projects/scdrone
./scripts/dev-up.sh
# in another shell: sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550
node scripts/sitl-smoke.mjs
```
Expected: all five stages pass.

If SITL is absent, report that clearly and verify at least stages 1–2 are reachable by
confirming `GET /api/command` responds and the envelope rejects `alt: 900` with 422.

Report exactly what ran and what did not. **Do not claim the smoke test passed if it did
not run.**

- [ ] **Step 4: Commit**

```bash
cd ~/Projects/scdrone
git add scripts/sitl-smoke.mjs scripts/dev-up.sh
git commit -m "test: SITL end-to-end smoke test and dev launcher"
```

---

## Spec coverage

| Spec section | Covered by |
|---|---|
| §2.1 Process topology | Task 1 (docker), Task 9 (bridge), Task 10 (web). Commander runtime is **Plan 4**. |
| §2.2 Repo layout | Task 1, amended to add `packages/runtime` |
| §3.4 `dispatch()` I/O half | Task 7 |
| §3.5 Capability tiers | Task 4 (registry column), Task 7 (the branch) |
| §3.6 Swarms → control groups | Deferred to **Plan 3** — no `control_groups` table yet, nothing needs it |
| §4.3 Policy envelope wiring | Task 3 (config), Task 10 (applied on every order) |
| §7 Port manifest — bridge | Task 9 |
| §7 Port manifest — telemetry | Task 2 |
| §8 Data model — `units`, `orders` | Task 1. `control_groups` in Plan 3; `agents` in Plan 4. |
| §9 Testing — SITL smoke | Task 11 |

---

## Done criteria

- [ ] `npm test` passes: 154 (commands) + 66 (runtime) = **220 tests**, 0 failures
- [ ] `npm run typecheck` exits 0 across all workspaces
- [ ] `docker compose up -d` brings up Postgres with both tables and two seeded units
- [ ] The bridge starts, connects to the broker, and subscribes to the four command topics
- [ ] `GET /api/command` returns the live world
- [ ] `POST /api/command` with `alt: 900` returns 422 with an `alt_ceiling` violation
- [ ] Every order, passed or refused, appears in the `orders` table
- [ ] With SITL running, `scripts/sitl-smoke.mjs` completes all five stages

**Next:** Plan 3 — MapLibre + canvas renderer, marquee select, control groups, ghost preview. The first plan with a UI.
