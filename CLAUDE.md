# CLAUDE.md

Guidance for Claude Code working in this repository.

## What this is

**scdrone** is an orchestration layer for fleets of drones and robots, driven through an RTS-style map interface. Two halves to the thesis:

1. **Direct control should feel like an RTS** — marquee-select units, control groups, right-click to move, snap into formations. The interaction model is StarCraft, not a waypoint-list GCS.
2. **Agents are commanders you delegate to** — hand a group of units an objective; the agent owns them and issues orders until relieved. The human supervises by exception.

The long-term bet is that units carry their own edge AI, so the platform's durable job is **intent distribution, deconfliction, and human oversight at scale**. Waypoint resolution is a compatibility shim for units that can't yet think, not the main path.

### Relationship to FLAI_GCS_Version

scdrone is a clean-room rebuild of `~/Projects/FLAI_GCS_Version`. That project stays in git as the archive — no feature code was deleted, it simply stopped being loaded. Roughly 6,400 of its 62,754 frontend lines were portable (~10%); the rest was four parallel AI pipelines plus adjacent products (chat/RAG, model manager, HUD/CV, wiki, developer workspace).

## Read these first

- `docs/superpowers/specs/2026-08-18-scdrone-design.md` — the architecture. Start here.
- `docs/superpowers/plans/` — one implementation plan per phase, in date order.

## Status

| Plan | State |
|---|---|
| 1 — `packages/commands` | ✅ pure core: vocabulary, geometry, `plan()`, envelope, deconfliction |
| 2 — bridge + dispatch | ✅ a `curl` flies a SITL drone end to end |
| 3 — kinematic model | ✅ 3D position + velocity, CPA prediction, `stack` formation |
| 4 — map + renderer | ✅ RTS map: marquee select, control groups, right-click move, ghost preview, VANTA chrome |
| 5 — commander runtime | ✅ delegation, event-driven wake, approval queue, ownership halos |

Work happens on branch `feat/commands-package`. 491 tests.

## Development

```bash
npm install
npm test          # all workspaces
npm run typecheck
npm run build

./scripts/dev-up.sh          # docker + bridge + web
node scripts/sitl-smoke.mjs  # five-stage acceptance test against SITL
```

Ports are deliberately offset so scdrone runs alongside a live FLAI stack: **Postgres 5433, MQTT 1884, MQTT-WS 9002, web 3210**. FLAI's dev server lives on 3111 — leave it alone.

### SITL requires a MAVProxy relay

```
arducopter → udp:14551 → mavproxy.py → udp:14550 → bridge
```

The bridge is a pure listener: it never emits a GCS heartbeat and never sends `REQUEST_DATA_STREAM`. ArduPilot only streams `GLOBAL_POSITION_INT` once a GCS asks, so a bare UDP link yields only HEARTBEAT and TIMESYNC. **Do not "fix" this by adding heartbeat logic to `bridge.js`** — see the constraint below.

```bash
arducopter --model quad --sysid 1 --uartA udpclient:127.0.0.1:14551 \
  --defaults $ARDUPILOT/Tools/autotest/default_params/copter.parm
mavproxy.py --master=udpin:0.0.0.0:14551 --out=udp:127.0.0.1:14550
```

## Architecture

```
packages/
  commands/   pure core — zero runtime dependencies, no I/O, no clock
  runtime/    I/O layer — MQTT, Postgres, telemetry cache, dispatch
  bridge/     MAVLink ↔ MQTT, ported near-verbatim from FLAI
  commander/  agent runtime — the only new process; owns no execution path of its own
apps/
  web/        Next.js — API routes and the map
```

### One command vocabulary

Nine verbs — `goto`, `move`, `form_up`, `takeoff`, `land`, `halt`, `orbit`, `follow`, `look_at`. Both the mouse and the LLM emit the same `Command` values into the same executor. There is exactly one execution path (`POST /api/command` → check → dispatch → log), which is what makes a second pipeline structurally impossible rather than merely discouraged. The predecessor accumulated four.

Three rules govern the type:

- **Every command names its units explicitly.** No ambient "current selection", so a gesture and a tool call are indistinguishable downstream.
- **Commands carry symbols, never computed geometry.** `form_up` carries `shape: "wedge"`; the planner computes slots. A model cannot emit a coordinate because no field accepts one.
- **Derived values are not parameters.** No `spacing_m`, and no `bearing_deg` on `form_up` — both are computed. Every removed parameter is a removed hallucination surface. `move` is the exception that proves it: there the bearing is the order, not a derived value, and withholding it forced a 7B to invent latitudes it measurably could not compute (spec §3.2 amendment).

### Pure / impure split

`plan(command, world) → UnitTarget[]` is pure and lives in `commands`. `dispatch(targets)` does I/O and lives in `runtime`. That split is why the browser can draw a ghost preview with the *identical* function the server uses to dispatch.

### One executor, two callers

`executeOrder()` in `packages/runtime` is the only path from a command to an aircraft. The
web API route calls it for pilot gestures; the commander calls it for agent tool calls. It
is a function rather than a convention because a second caller would otherwise
re-implement `check → dispatch → log` in good faith, and the divergence would be invisible
— both paths would work, and they would slowly stop agreeing about what is safe.

**Agents may not bypass it, and neither may anything added later.**

### Running the commander

```bash
set -a; . ./apps/web/.env.local; set +a
./node_modules/.bin/tsx packages/commander/src/index.ts   # tsx, not node: .js imports resolve to .ts
./scripts/vllm-up.sh                                      # serves the agent model on :8009
node scripts/commander-smoke.mjs                          # six-stage acceptance
```

**Restart the commander after any change to `packages/runtime` or `packages/commands`.**
`tsx` does not hot-reload, and a stale commander will happily run code that no longer
exists — an hour was lost to exactly that.

### What the agent can and cannot do

Measured against Qwen2.5-7B-AWQ, and load-bearing for anyone extending this:

- It **cannot** compute destination coordinates. Asked for 80 m north it emitted 10 m, and
  got the hemisphere sign wrong half the time. Hence the `move` verb — bearing and distance
  are lifted straight from the objective and `plan()` does the geodesy. **Do not add a verb
  that asks a model for a latitude.**
- It **does not** reliably recognise that it has already met a position-relative objective,
  even shown its own prior identical order and told to issue exactly one. The repeat
  breaker in `agents.ts` is what stops the aircraft; without it one ran 493 m downrange.
- Objectives should name a **fixed** reference, not "where you are now" — the latter is
  satisfied by no position at all.

### Map interaction

The RTS gesture map takes both of MapLibre's drag buttons, so `dragPan` is disabled and
pan is rebound to the middle button. Wheel zoom and arrow-key pan are MapLibre's own
defaults, untouched.

```
left-drag   marquee select      right-click   move (goto)
left-click  select unit         middle-drag   pan
shift+left  extend selection    wheel         zoom
1-9         recall group        ctrl+1-9      assign group
```

**The overlay canvas is `pointer-events: none`.** It sits on top of the map, so without
that it swallows every event — MapLibre loses its gestures and the selection handlers,
which attach to the map's own canvas container, never fire. The layer draws; it does not
listen.

### Kinematic conventions

- `Vec3 = {e, n, u}` — metres, East-North-Up, right-handed. `vec3()` normalises signed zero (`-0` breaks `Object.is` comparisons invisibly).
- Frames anchor **per-operation at the group centroid**. The linearisation is under 5 cm at formation scale, under 0.5 m at 5 km — both pinned by tests.
- MAVLink reports **NED**. The flip to ENU (`u = -down`) happens exactly once, in `commands/telemetry.ts`.
- **Velocity is an input to planning, never an output.** ArduPilot's GOTO commands position only, so `UnitTarget` stays positional.
- Predicted conflicts **warn, they do not block**. Straight-line extrapolation over turning aircraft produces false positives; the signal earns veto power by being right first.

## Hard constraints

**`packages/commands` has zero runtime dependencies.** Permanent, not incidental. If something seems to need one, the design is wrong.

**Do not modify command handlers in `packages/bridge/src/bridge.js`.** It is a near-verbatim port of 1,691 lines encoding empirically-derived ArduPilot behaviour — Copter rejecting `DO_REPOSITION`, position-target repeat bursts, mode-settling delays, arm-wait races, takeoff cooldowns. Those constants are months of SITL debugging, not style. It currently differs from the FLAI original by 6 hunks; verify with:

```bash
diff <(sed 's/[[:space:]]*$//' ~/Projects/FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js) \
     <(sed 's/[[:space:]]*$//' packages/bridge/src/bridge.js)
```

Telemetry-path additions are fine. Command sequences are not.

**Regression nets.** `formationGeometry.test.ts`, `plan.test.ts`, and `envelope.test.ts` were written against behaviour that flies real aircraft. If a refactor breaks one, the refactor is wrong — investigate, don't edit the test.

## Working style

Fourteen defects were found during Plans 1–3, almost all of them in the *specs and tests* rather than the implementations — assertions whose chosen inputs made them impossible, tolerances pinned to an implementation detail rather than a behaviour, a documented guarantee the code could not deliver.

The habit that caught them: **test the property, not the code.** When a comment claims something ("this assignment is non-crossing", "this respects the altitude ceiling"), write something that checks the claim. And when a test fails, stop and diagnose before adjusting anything — the failing test is right more often than not.

Database: raw SQL via `pg`, no ORM. `db/init.sql` is rebased rather than migrated; the project is pre-release.
