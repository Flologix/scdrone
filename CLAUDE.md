# CLAUDE.md

Guidance for Claude Code working in this repository.

## What this is

**scdrone** is an orchestration layer for fleets of drones and robots, driven through an RTS-style map interface. Two halves to the thesis:

1. **Direct control should feel like an RTS** — marquee-select units, control groups, right-click to move, snap into formations. The interaction model is StarCraft, not a waypoint-list GCS.
2. **Agents fly through MCP** — any MCP client connects to `/api/mcp` and gets the same ten verbs the mouse has, plus code-decided order progress. The human supervises by exception and can take any unit back.

The long-term bet is that units carry their own edge AI, so the platform's durable job is **intent distribution, deconfliction, and human oversight at scale**. Waypoint resolution is a compatibility shim for units that can't yet think, not the main path.

### Relationship to FLAI_GCS_Version

scdrone is a clean-room rebuild of FLAI_GCS_Version, an earlier private project. That project stays in git as the archive — no feature code was deleted, it simply stopped being loaded. Roughly 6,400 of its 62,754 frontend lines were portable (~10%); the rest was four parallel AI pipelines plus adjacent products (chat/RAG, model manager, HUD/CV, wiki, developer workspace).

## Read these first

- `docs/superpowers/specs/2026-08-18-scdrone-design.md` — the architecture. Start here.
- `docs/superpowers/plans/` — one implementation plan per phase, in date order.
- `docs/superpowers/specs/2026-12-10-roles-and-tasks.md` — roles, abilities, tasks, autocast; survey is the first built.

## Status

| Plan | State |
|---|---|
| 1 — `packages/commands` | ✅ pure core: vocabulary, geometry, `plan()`, envelope, deconfliction |
| 2 — bridge + dispatch | ✅ a `curl` flies a SITL drone end to end |
| 3 — kinematic model | ✅ 3D position + velocity, CPA prediction, `stack` formation |
| 4 — map + renderer | ✅ RTS map: marquee select, control groups, right-click move, ghost preview, VANTA chrome |
| 5 — commander runtime | ✅ built, then **removed** (2026-11-22) in favour of the MCP endpoint |
| 6 — live link | ✅ Fleet (order tracking, continuous orbit/follow), acks + STATUSTEXT + GPS from the bridge, MCP at `/api/mcp` |
| 7 — roles & tasks | ✅ loadout → roles, zones, the `survey` task (lanes as a shared job, handover, path checks), smart right-click |

593 tests. SITL acceptance scripts: `sitl-smoke.mjs`, `motion-check.mjs`, `mcp-check.mjs`, `link-loss-check.mjs`, `battery-check.mjs`, `setup-check.mjs`, `mixed-check.mjs`, `survey-check.mjs`; `link-check.mjs` is the preflight for real aircraft.

## Development

```bash
npm install
npm test          # all workspaces
npm run typecheck
npm run build

docker compose up -d --wait    # EVERYTHING in Docker incl. 3 SITL copters (tester path)
./scripts/dev-up.sh            # dev path: only postgres+mosquitto in Docker, bridge + web on host
ARDUPILOT=~/Projects/ardupilot-sitl ./scripts/sitl-up.sh 3   # prebuilt SITL; see README
./scripts/stack-restart.sh     # restart bridge + web after changing their code
node scripts/sitl-smoke.mjs    # five-stage acceptance test against SITL
node scripts/motion-check.mjs  # every verb, measured against plan(), with N aircraft
node scripts/mcp-check.mjs     # an MCP client flies the fleet
```

Ports are deliberately offset so scdrone runs alongside a live FLAI stack: **Postgres 5433, MQTT 1884, MQTT-WS 9002, web 3210**. FLAI's dev server lives on 3111 — leave it alone.

### All-in-Docker (`docker-compose.yml`, `docker/`)

One `scdrone-app` image runs both the bridge and the web app (`next start`); `scdrone-sitl`
runs N `arducopter` + one MAVProxy (`docker/sitl-entrypoint.sh`, same layout as
`sitl-up.sh`). MAVProxy is installed `--no-deps` — its GUI deps were ~1 GB. The map's
MQTT WebSocket URL defaults to `ws://<page host>:9002` when `NEXT_PUBLIC_MQTT_WS_URL` is
unset (the images leave it unset), so the map works from other machines. Checks run in the
stack with `docker compose exec web node scripts/…`.

**ArduPilot's pre-arm bit lies at cold boot.** SYS_STATUS's PREARM_CHECK goes healthy ~10 s
before ARM stops failing with "Need Position Estimate" (measured: bit at +24 s, armable at
~+35 s). The sitl healthcheck is therefore time-based (50 s), and the check scripts wait
for `prearm_ok` to have *held* 15 s. A real aircraft is normally powered long before
flight, so the app itself does not second-guess the bit; the refusal still comes back
with the autopilot's reason.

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
  runtime/    I/O layer — MQTT, Postgres/PGlite, telemetry cache, dispatch
  bridge/     MAVLink ↔ MQTT, ported near-verbatim from FLAI
  link/       MAVLink connections (serial/UDP/TCP) relayed to the bridge — replaces MAVProxy
apps/
  web/        Next.js — API routes and the map
  desktop/    one-command launcher: Aedes broker + link service + bridge + web on PGlite
```

### Two ways to run, one codebase

- **Docker / dev-up.sh** — Postgres, Mosquitto, MAVProxy. `db/seed-sitl.sql` seeds SITL-1..8.
- **Desktop / `npm start -w @scdrone/desktop`** — `DATABASE_URL=pglite:///dir` (Postgres
  in WASM, in the web process; `db.ts` keeps it on globalThis — two instances on one
  data dir would corrupt it), Aedes in the launcher on the same ports, and
  `packages/link` as the GCS: heartbeat, REQUEST_DATA_STREAM, one relay socket to the
  bridge (on 14560, so 14550 is free for aircraft). Links are rows in `links`, pushed to
  the link service as a retained MQTT message. No units are seeded; an unknown sysid
  registers itself (`runtime.ts`, `SCDRONE_AUTO_REGISTER=0` disables).

**Desktop app** (`apps/desktop/src/main.js`, `npm run dist -w @scdrone/desktop`): Electron
spawns local.js as a child on its own binary (`ELECTRON_RUN_AS_NODE`). Keep it that way —
with the stack in the main process, a stalled window stopped the broker accepting (23
queued MQTT connections, web 500s), and a stopped GCS heartbeat trips FS_GCS on a real
aircraft. The child exits when its stdin closes (the only signal that reaches it on
Windows); `stop()` returns one shared promise (stdin raises both `end` and `close`) and
kills each child's process group (Next's worker ignores SIGTERM). `stage.mjs` builds Next
`standalone` with the developer's `.env*` set aside (NEXT_PUBLIC_* would be inlined), and
`after-pack.cjs` copies the server in because electron-builder prunes its node_modules.

Both flew `motion-check.mjs` 12/12 against the same SITL (closest approach 8.1 m via
MAVProxy, 8.5 m via the link service).

### One command vocabulary

Ten verbs — `goto`, `move`, `form_up`, `takeoff`, `land`, `halt`, `orbit`, `follow`, `look_at`, `survey`. Both the mouse and the LLM emit the same `Command` values into the same executor. There is exactly one execution path (`POST /api/command` → check → dispatch → log), which is what makes a second pipeline structurally impossible rather than merely discouraged. The predecessor accumulated four.

Three rules govern the type:

- **Every command names its units explicitly.** No ambient "current selection", so a gesture and a tool call are indistinguishable downstream.
- **Commands carry symbols, never computed geometry.** `form_up` carries `shape: "wedge"`; the planner computes slots. A model cannot emit a coordinate because no field accepts one.
- **Derived values are not parameters.** No `spacing_m`, and no `bearing_deg` on `form_up` — both are computed. Every removed parameter is a removed hallucination surface. `move` is the exception that proves it: there the bearing is the order, not a derived value, and withholding it forced a 7B to invent latitudes it measurably could not compute (spec §3.2 amendment).

### Pure / impure split

`plan(command, world) → UnitTarget[]` is pure and lives in `commands`. `dispatch(targets)` does I/O and lives in `runtime`. That split is why the browser can draw a ghost preview with the *identical* function the server uses to dispatch.

### One executor, wrapped by the Fleet

`executeOrder()` in `packages/runtime` is the only path from a command to an aircraft. It
is a function rather than a convention because a second caller would otherwise
re-implement `check → dispatch → log` in good faith, and the divergence would be invisible
— both paths would work, and they would slowly stop agreeing about what is safe.

**Agents may not bypass it, and neither may anything added later.**

Every caller reaches it through `Fleet.execute()` (`packages/runtime/src/fleet.ts`), held
on the web runtime singleton: pilot gestures, approvals and MCP tool calls alike. The
Fleet adds what happens after dispatch:

- **Progress per unit** — sent → accepted (autopilot ack) → arrived, or rejected (with the
  autopilot's STATUSTEXT reason), refused, queued, superseded, stopped, timeout. Decided
  by `goalReached()` in `progress.ts` from telemetry, never by a model.
- **Continuous orders** — orbit and follow re-issue goto setpoints every second. Each tick
  re-runs `targetViolations()` (the envelope's hard limits); a breach halts the units
  through `execute()`, so it is audited. Setpoints themselves are not audit rows.
- **Ownership** — the latest order that reaches a unit owns it, so the pilot always
  preempts. An agent naming a unit another agent is flying gets `UnitsHeld`.
- **Battery watchdog** — `check()` sees the battery only at issue time, so each tick the
  Fleet lands any airborne aircraft (GUIDED/BRAKE, fresh telemetry, known battery) below
  the reserve, issued as `{ kind: "watchdog" }`. An operator-approved order is exempt
  down to the floor; nothing is exempt below it. The superseded order's `detail` says
  why. An aircraft with another below it (parked, or lower in a stack) is first sent
  to the nearest clear spot (`clearLandingSpot()` in `commands/landing.ts`), then
  landed; the watchdog's own orders are exempt from the battery limits, not the others.
- **Recovery verbs and the envelope** — `land` and `halt` ignore the geofence (they do
  not move the aircraft sideways); `halt` also ignores spacing. `land` keeps spacing:
  descending onto a parked aircraft is the collision it exists for.

### MCP

`apps/web/src/mcp.ts` + `app/api/mcp/route.ts`. Verb tools are generated from
`commandTools()`, plus `get_fleet` and `get_order`; every verb takes `wait_s`. Orders are
issued as `agent:mcp:<client name>`. `SCDRONE_MCP_TOKEN` gates it with a bearer token.

Setup tools live in `apps/web/src/mcpSetup.ts`: connections, aircraft registry,
`preflight()` (pure, `runtime/preflight.ts`). Two things agents may not do, by design:
change `site_config` (a model must not loosen its own limits), and disconnect a link
carrying an airborne aircraft (it trips FS_GCS). Setup acts are logged as
`[mcp:setup] <agent>: …`, not audit rows — they are not orders. `setup-check.mjs`
proves the flow against SITL (needs the link service, i.e. the desktop stack).

### Voice

`commands/voice.ts` (`parseUtterance`, pure, 41 tests incl. real Whisper transcripts)
turns words into Commands; `apps/web/src/voice/` captures push-to-talk (V) and runs
whisper-tiny.en in a Web Worker on onnxruntime-web. **Grammar, not a model** — the same
lesson as `move`. Halt/land dispatch at once; everything else waits for "confirm"/Enter.
`apps/web/scripts/voice-assets.mjs` (run by `npm run build`) copies the WASM runtime and
downloads the model into `public/voice/` so it works offline; transformers.js would
otherwise fetch both from CDNs. Measured on Piper-synthesised orders: tiny.en ~0.7 s per
phrase, base.en ~1.3 s, same transcripts — and base heard "radius" as "radio", which the
grammar now accepts. Installing transformers needs `ONNXRUNTIME_NODE_INSTALL_CUDA=skip`
on a machine with CUDA 13 (onnxruntime-node's postinstall cannot handle it).

### Vehicle types

Units are `multicopter`, `rover` or `fixed_wing`, reported by the vehicle itself: the
bridge publishes `vehicle_class`/`mav_type` from HEARTBEAT (a telemetry-path addition),
and self-registration uses — and corrects the registry to — what the vehicle says.
`commands/vehicles.ts` is the one place that knows the differences:

- **ArduPilot numbers its modes per vehicle.** Copter GUIDED (4) is ArduPlane's ACRO;
  Copter BRAKE (17) is a quadplane's QSTABILIZE. The bridge's mode table is copter-only,
  so dispatch sends copters names (guarded by `dispatch.test.ts`) and rovers/planes
  numeric `custom_mode` — which the bridge passes straight through. Before this, a
  plane's takeoff put it in ACRO and armed it. A test asserts no rover or plane is ever
  sent a mode *name*.
- halt = BRAKE / HOLD / LOITER; land = LAND / — / RTL (a plane cannot land in place).
- `check()` refuses what a vehicle cannot do (`unsupported`, with the reason): rovers do
  not take off or land; planes do not form up, follow, look_at, or orbit tighter than 80 m.
- The watchdog stops a low rover (halt), sends a low plane home (land → RTL), and
  copters keep the move-clear-then-land path.
- The map draws a chevron, a swept-wing silhouette or a notched box; the roster tags
  PLANE / ROVER.

Verified through the real link service and bridge with emulated MAVLink vehicles (a
plane and a rover on UDP): registered as fixed_wing/rover, modes named from their own
tables, and the DO_SET_MODE they received was 12/11/4/15 for plane halt/plane
land/rover halt/plane takeoff. `scripts/mixed-check.mjs` flies ArduPlane and ArduRover
SITL (`SITL_PLANES=1 SITL_ROVERS=1 docker compose up -d --build --wait`) — **not yet
run**: plane takeoff (GUIDED → ARM → NAV_TAKEOFF) is unproven on ArduPlane.

### Roles, zones and tasks

`commands/roles.ts`: a unit's **loadout** (`units.loadout`: camera, thermal, lidar, gripper,
winch, sprayer, relay) decides its **roles**, derived and never stored. `commands/survey.ts`
is the first **task** — a behaviour with phases and progress, not a destination. The
command names a **zone** (`zones` table; drawn on the map with Z, named by agents, never
authored by them) and an altitude; lanes, spacing and direction are derived.

- **The job owns the lanes.** `surveyStep()` (pure) advances units, hands a leaver's lanes
  to whoever finishes nearest them, and lets an idle unit take the far half of the longest
  queue. The Fleet holds the job and steps it every tick; units are `active` until every
  lane is flown, then `arrived` — an active survey is not `done` (orbit's is).
- **Paths, not only waypoints.** The envelope checks targets; a lane is a long line
  between two. Measured in SITL: a unit taken back and parked mid-lane at survey height
  was passed at 3.3 m, with both lane ends clear. `pathObstruction()` now checks the line
  to each waypoint against every other aircraft in 3D; a blocked unit is sent a hold at
  its own position (it may already be flying that lane), waits, and after 20 s skips the
  lane (`progress.skipped`, with the reason). Only a non-spacing breach stops the job.
- **A survey never launches anything.** The bridge turns a goto to a grounded aircraft into
  a takeoff; `check()` refuses a survey for a non-rover below 3 m (`on_ground`).
- `check()` holds every lane end to the ceiling and fence at issue time.
- Not built: camera triggering (needs a bridge command handler — ask first), fixed-wing
  lanes, intent-tier task status, the other roles. Autocast is specified, not built,
  beyond lane handover.
- `upgradeSchema()` (`runtime/schema.ts`) brings an existing database up to init.sql at
  startup — a desktop install's PGlite dir outlives the code that made it. When init.sql
  gains a column or table, add it there too.

`survey-check.mjs` (SITL, 4+ copters) passed 8/8: refusals, three surveyors, one taken
back mid-job (straight up, and with `TAKEBACK=east` sideways across the lanes), every lane
flown, closest approach 12.7 m.

### What models can and cannot do

Measured against Qwen2.5-7B-AWQ when the commander was in-process. Still load-bearing
for anyone designing tools for agents:

- A small model **cannot** compute destination coordinates. Asked for 80 m north it
  emitted 10 m, and got the hemisphere sign wrong half the time. Hence the `move` verb.
  **Do not add a verb that asks a model for a latitude.**
- It **does not** reliably recognise that it has met a position-relative objective. That
  is why order progress is computed by the Fleet and handed to the agent, not left to it.

### SITL motion facts (measured 2026-11-22, ArduCopter stable SITL, 3 aircraft)

- **A landed copter stays in LAND, and ArduPilot refuses to arm in LAND.** Takeoff is
  therefore GUIDED → ARM → TAKEOFF. Arming first failed every second takeoff.
- The bridge turns a `goto` to a grounded aircraft into a takeoff. Anything that wants to
  turn an aircraft in place (look_at) must check it is airborne first — `dispatch()` does.
- `goto` already carries `yaw_deg`, so look_at, orbit and follow need no new bridge
  command handlers — they are goto setpoints with a heading.
- **The bridge drops an unknown mode silently.** BRAKE was missing from its table, so
  halt never worked. `dispatch.test.ts` now reads the bridge's table and fails if
  dispatch sends a mode the bridge cannot resolve.
- EKF_STATUS_REPORT is in the **ardupilotmega** dialect. Looked up in `common`, `ekf_ok`
  was never published.
- ArduPilot refuses ARM in ~0.4 s; dispatching a 3-unit takeoff takes ~2.5 s. Acks
  routinely beat their order's registration, so the Fleet buffers and replays them.
- A freshly booted SITL refuses to arm ("Need Position Estimate") for a while **even
  after `ekf_ok` is true**. `prearm_ok` (SYS_STATUS's PREARM_CHECK bit, published by the
  bridge) is the autopilot's own verdict — wait for that, not the EKF flag.
- SITL batteries drain across runs; at the 20 % reserve every order queues for approval.
  `./scripts/sitl-restart.sh 3` gives fresh ones.

### Dev-server gotchas

- **Next.js bundles `@scdrone/runtime` once per route.** The Fleet on the runtime
  singleton comes from whichever route loaded first, so `instanceof` against a class
  imported in another route fails. Recognise errors by name (`UnitsHeld.is()`).
- **HMR does not replace the singleton.** Changed Fleet/runtime code is not live until the
  web process restarts. Use `scripts/stack-restart.sh`, which kills by port owner — a
  saved `$!` from `setsid` can name a process that already forked away, leaving the old
  server serving old in-memory state behind new code.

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
