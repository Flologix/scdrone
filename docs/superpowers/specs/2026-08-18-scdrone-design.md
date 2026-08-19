# scdrone — Design Spec

**Date:** 2026-08-18
**Status:** Approved for planning

---

## 1. What this is

scdrone is an **orchestration layer for fleets of semi-autonomous drones and robots**, driven
through an RTS-style map interface.

The thesis has two halves:

1. **Direct control should feel like an RTS.** Marquee-select units, assign control groups,
   right-click to move, snap into formations. The interaction model is StarCraft, not a
   waypoint-list GCS.
2. **Agents are commanders you delegate to.** You hand a group of units to an agent with an
   objective. The agent owns those units and issues orders over time until you relieve it. You
   supervise by exception rather than authorizing every move.

The long-term bet is that units carry their own edge AI. The platform's durable job is therefore
**intent distribution, deconfliction, and human oversight at scale** — not micromanaging
autopilots. Waypoint resolution is a compatibility shim for units that can't yet think, not the
main path.

### Relationship to FLAI_GCS_Version

scdrone is a clean-room rebuild. `FLAI_GCS_Version` remains in git as the archive: no feature
code is deleted anywhere, it simply stops being loaded. Roughly 6,400 of its 62,754 frontend
lines are genuinely portable (~10%); the rest is either duplication (four parallel AI pipelines)
or adjacent products (chat/RAG, model manager, HUD/CV, wiki, developer workspace).

---

## 2. Architecture

### 2.1 Process topology

Four localhost processes, all packageable under the existing Electron `ServiceManager` pattern:

```
┌─────────────┐   HTTP    ┌──────────────┐
│  Next.js    │◄─────────►│  commander   │   long-lived agents,
│  UI + API   │           │  runtime     │   event detectors,
└──────┬──────┘           └──────┬───────┘   live telemetry cache
       │                         │
       │  ┌──────────────────────┴────┐
       └─►│      MQTT (mosquitto)     │◄──── bridge ◄──── SITL/UDP
          └───────────────────────────┘
                     │
              ┌──────┴──────┐   ┌─────────────┐
              │  Postgres   │   │    vLLM     │
              └─────────────┘   └─────────────┘
```

The **commander runtime** is the only genuinely new process. It subscribes to MQTT telemetry,
holds live world state in memory, runs event detectors, and hosts delegated agents. Next.js
reaches it over a localhost HTTP control port guarded by a shared secret — the same pattern
`FLAI_SERVICE_MANAGER_URL` already establishes.

**Why a separate process:** FLAI runs its advisor loop in the browser
(`components/map/advisor/useAdvisorLoop.ts`). That is survivable for a suggestion panel and
fatal for commander agents — closing the tab would strand delegated units mid-flight. Agent
lifetime must be independent of any browser session.

### 2.2 Repo layout

An npm workspace, so the runtime and web app share types without a publish step:

```
scdrone/
  packages/
    commands/        # command vocabulary, geometry, envelope, deconfliction. Zero deps.
    runtime/         # I/O layer: MQTT, telemetry cache, unit registry, dispatch, verify
    bridge/          # MAVLink ↔ MQTT (ported)
    commander/       # agent runtime process
  apps/
    web/             # Next.js: UI + API
  db/
    init.sql         # one file; no migration pile
  docs/
```

`packages/commands` is deliberately dependency-free — types, geometry, validators, pure
functions. Both the web app and the commander import it. This is what makes a second execution
pipeline structurally impossible: there is one definition of what a command *is*, and adding a
second path would mean adding a second executor.

**Database:** raw SQL via `pg`, no ORM. scdrone is pre-release, so it rebases `init.sql` rather
than accumulating migrations.

---

## 3. The command vocabulary

This is the orchestration protocol — the wire format for "what the operator wants." Everything
else either produces commands or consumes them.

### 3.1 Type

```ts
type Command =
  | { verb: "goto";    units: UnitId[]; at: LatLng; alt?: Meters }
  | { verb: "form_up"; units: UnitId[]; shape: FormationId; at?: LatLng }
  | { verb: "takeoff"; units: UnitId[]; alt: Meters }
  | { verb: "land";    units: UnitId[] }
  | { verb: "halt";    units: UnitId[] }
  | { verb: "orbit";   units: UnitId[]; around: LatLng; radius: Meters }
  | { verb: "follow";  units: UnitId[]; target: UnitId }
  | { verb: "look_at"; units: UnitId[]; at: LatLng }
```

### 3.2 Three rules

**Every command names its units explicitly.** No implicit "current selection," no ambient swarm
context. This is what lets a mouse click and an LLM tool call be the same thing — neither has
privileged access to hidden state.

**Commands carry symbols, never computed geometry.** `form_up` carries `shape: "wedge"`; the
executor computes slot positions. A model cannot emit a formation-slot coordinate because there
is no field for one. Geometry correctness is enforced by the type system, not by prompting.

**Derived values are not parameters.** Bearing derives from centroid→target. Spacing comes from
a unit-class default. Both were parameters on FLAI's nine-parameter `move_swarm`; every deleted
parameter is a deleted hallucination surface.

**A ninth verb, and the refinement Rule 2 needed (Plan 5 amendment).** Rule 2 claims "a model
cannot emit a coordinate because no field accepts one." That was not true of `goto`, whose `at`
is a `LatLng` — and measurement showed it mattered. Asked through the agent loop for 80 m north,
Qwen2.5-7B-AWQ emitted a destination 10 m away; asked for 200 m it emitted 10 m *south*. It
produced the same ~10 m offset for every distance requested and got the hemisphere sign wrong in
half the trials. Small models cannot do this arithmetic, and a wrong-direction order is perfectly
legal, so the envelope never catches it.

The fix is this section's own principle applied properly. `move` takes `bearing_deg` and
`distance_m` — both lifted straight out of the objective with no arithmetic — and `plan()`
computes the destination with the geodesy it already had. Re-measured across the same four
objectives: **0% error on all of them.**

Bearing is a parameter here and that does not contradict Rule 3, which forbids parameters whose
correct value is *computable from the others*. On `form_up`, bearing is derived from
centroid→target, so exposing it invites a facing that contradicts the movement. On `move` there is
no target to derive anything from: the bearing **is** the order. Withholding it is exactly what
forced the model to invent a latitude instead.

`goto` stays, unchanged, for the mouse — a right-click has a real coordinate to give.

### 3.3 Provenance envelope

```ts
type Order = {
  id: OrderId
  command: Command
  issuedBy: { kind: "pilot" } | { kind: "agent"; agentId: AgentId }
  issuedAt: number
}
```

Provenance drives the map: units whose last order came from an agent render with that agent's
ownership halo. This is the affordance that makes delegation legible at a glance.

### 3.4 Execution — pure half, I/O half

```
plan(command, world) → UnitTarget[]     // pure; all geometry lives here
dispatch(targets)    → OrderResult      // MQTT publish + verification
```

**Kinematic model (Plan 3 amendment).** Units carry position *and* velocity as `Vec3`
values in a local East-North-Up tangent frame anchored per-operation at the relevant
centroid. Formations are `Vec3` offsets in a body frame, so altitude is a real dimension
rather than a side-channel scalar. Velocity is an input to planning, not an output —
ArduPilot's GOTO path commands position only, so `UnitTarget` stays positional and the
dispatch wire format is unchanged.

`plan()` being pure buys two properties:

- It is the entire testable surface for formation correctness — input/output, no mocking.
- The client can call it to render a **ghost preview** of exactly where units will land before
  the operator commits. Right-drag to set facing and the ghosts rotate live. This is the single
  interaction that makes the app feel like an RTS rather than a GCS, and it exists only because
  geometry is deterministic and separated from I/O.

**One executor, two callers (Plan 5 amendment).** Through Plan 4 the `check → dispatch → log`
sequence lived inline in the web API route. Plan 5 extracts it to `executeOrder()` in
`packages/runtime`, called by both that route and the commander process. A commander that
re-implemented the sequence would be precisely the second pipeline this section exists to prevent —
the constraint holds because there is one function, not because there is one convention.

### 3.5 Capability tiers

```ts
type UnitTier =
  | { tier: "waypoint" }              // ArduPilot today — plan() resolves
  | { tier: "intent"; verbs: Verb[] } // edge AI — command passes through
```

Declared on connect, stored on the unit record.

```
Command (intent)
   │
   ├─► unit accepts intent  ──► publish command as-is; unit's edge AI resolves it
   │
   └─► unit needs waypoints ──► plan() resolves to UnitTarget[]; publish those
```

Every v1 unit is `waypoint`, so the `intent` branch is close to a switch statement today. It
goes in now because the command stays intent-shaped on the wire — adding a tier-1 unit later
becomes a new branch rather than a new protocol.

### 3.6 Swarms demote to control groups

FLAI treats a swarm as a first-class entity: `device_swarms`, `device_swarm_members`,
`resolveSwarm`, `swarmAdmin`, `createSubswarm`, and swarm-flavored duplicates of most drone
tools (`swarmControl.ts` alone is 1,272 lines).

In RTS terms a swarm is a **named control group** — a saved selection. So swarms become UI sugar
over `UnitId[]`, not an entity the executor knows about. This deletes the swarm/drone tool
duplication and two tables.

### 3.7 The LLM tool surface is generated

Eight verbs become eight tools, generated mechanically from the `Command` type. There is no
hand-maintained registry that can drift from the executor.

This also removes the need for `toolSelection.ts`. FLAI's own `registry.ts` documents the
problem it works around: *"Tool schemas dominate the prompt for small models (~84% of it at full
registry)."* Eight small schemas fit a 4B context without assistance.

---

## 4. Commander runtime

### 4.1 Delegation

```ts
delegate({ units: UnitId[], objective: string }) → AgentId
```

The runtime instantiates an agent that **owns** those units. Ownership is exclusive — one owner
per unit, enforced centrally.

There is no per-agent trust level. Every agent acts freely inside the policy envelope (§4.3) and
queues for operator approval outside it. Authority is a property of the envelope, not of the
agent — one place to reason about what any agent may do.

**The pilot always preempts.** A human order on an owned unit revokes agent ownership
immediately, with no negotiation. This single rule eliminates the entire class of
operator-versus-agent contention bugs.

**Preemption is per-unit (Plan 5 amendment).** A pilot order on `u-2` releases `u-2` alone; the
agent keeps its remaining units and receives the `revoked` event (§4.2) — which is why that event
exists. It may continue short-handed or declare the objective unachievable and release the rest.
Ending a working three-unit task because the pilot borrowed one aircraft is heavier than the
situation warrants.

Revocation happens on the pilot's *intent*, before the envelope is consulted, so an order
the envelope goes on to refuse still takes the units back. Verified live: a pilot `halt`
that came back `violate` released the unit anyway and woke the agent. The alternative —
revoking only on `pass` — would let a refused order look like a takeover while the agent
kept commanding the aircraft, which is the ambiguity "no negotiation" exists to remove.

### 4.2 Event-driven wake

Agents run only when something happens to their units. Between events they cost zero tokens.

| Event | Source |
|---|---|
| `arrived` | `arrivalDetector.ts` (ported) |
| `battery_below_reserve` | telemetry threshold |
| `telemetry_stale` | `deviceStaleness.ts` (ported) |
| `unit_lost` | link timeout |
| `objective_satisfied` | agent's own prior-turn assertion |
| `revoked` | pilot preemption |

An agent that wakes, determines nothing has changed, and sleeps is the common case and must be
cheap.

**The cheap path is code, not a model turn (Plan 5 amendment).** `shouldWake(agent, event, world)`
is a pure function in `packages/commands` that gates every event before it reaches the model. It
drops only what is definitionally immaterial: events about units the agent does not own, and repeats
that are not state transitions — 61%→60% battery is not a reserve crossing, and an already-arrived
unit with no new order does not re-fire `arrived`. Anything ambiguous wakes the agent; the guard
never exercises judgment that belongs to the model. Measured against a warm local 9B, a suppressed
event costs ~0 ms and zero tokens where a turn costs ~5 s.

### 4.3 Policy envelope

Code, not prompt. A hallucinating model cannot fly a unit through the ceiling.

```ts
type Envelope = {
  altCeilingM: number
  altFloorM: number
  geofence: Polygon
  minSpacingM: number
  batteryReservePct: number
  maxUnitsPerAgent: number
  maxRangeFromHomeM: number
}
```

Every order passes `check(order, envelope, world)` before dispatch, regardless of origin. Three
outcomes:

- **pass** → dispatch
- **violate** → reject with a named reason, returned to the agent as tool output so it can correct
- **exceeds-authority** → queue for operator approval, surfaced in the UI

Pilot orders bypass the approval queue but still hit hard safety limits.

**Approval re-plans (Plan 5 amendment).** A queued order stores its `Command` — symbols — never its
computed targets. The world moves while an entry waits, so approval re-runs `plan()` and `check()`
against current world: a fresh hard-limit violation is refused with its reason, otherwise it
dispatches. Approving means "yes, do this thing," not "yes, fly to these ninety-second-old
coordinates." The queue needs no table of its own — `orders` already records command, issuer and
verdict, so it carries one `approval` column (`pending | approved | refused`). The audit log is the
queue.

Ported seeds: `swarmSafety.ts` plus the `FLAI_ALT_CEILING_M`, `FLAI_MIN_SAFE_SPACING_M`, and
`FLAI_BATTERY_RESERVE_PCT` env reads, consolidated into one typed object.

### 4.4 Deconfliction

Lives in `packages/commands/deconflict.ts` because it is the platform's reason to exist: a unit
with onboard intelligence still sees only its own situation. Airspace deconfliction and task
arbitration are inherently central.

v1 scope is deliberately small — unit-ownership arbitration, minimum-spacing enforcement on
resolved targets, and altitude layering when groups cross. It is a pure function over world
state, with the same testability property as `plan()`.

### 4.5 Durability

Delegations persist to Postgres (`agent_id`, `unit_ids`, `objective`, `state`, `created_at`). On
runtime restart, agents rehydrate and resume from live telemetry rather than dropping their
units.

### 4.6 Model provider abstraction

The LLM client speaks only OpenAI-compatible chat-completions with tools — a surface llama.cpp,
Anthropic, and OpenAI all implement. One interface, one implementation in v1 — the engine is named
in the amendment below; cloud providers become a config change rather than a refactor.

**Engine (Plan 5 amendment).** v1 serves that interface with **vLLM**, chosen for its paged KV cache
and for keeping inference local. The client is a single `OpenAiCompatibleClient` reading base URL and
model from config, so vLLM, llama.cpp, ollama and cloud gateways are a config change rather than a
code change — exactly as this section intends. On a 12 GB card the practical fit is a 7B AWQ build
rather than the GGUF weights used elsewhere on the machine. A scripted provider replaying recorded
transcripts covers agent-loop tests without a GPU.

---

## 5. Map and renderer

### 5.1 The load-bearing rule: units never touch React

FLAI routes every telemetry tick through React state, re-rendering a `<Marker>` component per
device. That is the actual source of map slowness, and it is why the fix is architectural rather
than an optimization of the marker component.

```
MQTT telemetry ──► worldStore (plain mutable) ──► rAF loop ──► canvas.draw()
                        │
                        └──► React subscribes ONLY for chrome
                             (roster, agent rail, approval queue)
```

React renders chrome. Canvas renders the world, reading the store directly in a
`requestAnimationFrame` loop with interpolation between telemetry updates. Adding a hundred
units changes the draw loop's workload and nothing else.

### 5.2 Components

- **`MapView`** — MapLibre GL basemap and camera. Vector tiles from a local `.pmtiles` pack so
  it works fully offline inside the AppImage, with no tile-server dependency.
- **`UnitLayer`** — a single canvas. Units, selection rings, heading indicators, move trails,
  formation ghosts, and agent-ownership halos, all in one pass.
- **`SelectionController`** — marquee drag, click, shift-add, control groups 1–9,
  double-click-select-type. Hit-testing is a linear scan over screen-projected positions; a
  spatial index is added only if profiling demands it.
- **`CommandController`** — translates gestures into `Command` values and nothing else. Its
  thinness is what keeps it symmetric with the agent path.
- **`AgentRail`** — delegation UI: select units, assign objective, watch the order stream.
- **`ApprovalQueue`** — orders that exceeded authority, each showing the violated constraint.

### 5.3 Ghost preview

Hovering a move destination draws exactly where each unit will land, including resolved
formation slots, before commit. Enabled by `plan()` being pure and runnable client-side.

### 5.4 Agent ownership is visible

Units under agent control carry a colored halo keyed to the agent; affected units pulse when an
agent issues an order. Approve-by-exception only works if the operator can supervise by watching
the map rather than reading a log.

### 5.5 Not ported

Leaflet drawing/staging tools and the POI/zone editors. They return in v2 when zones come back
as agent context.

---

## 6. Design system

**Base: VANTA** (`~/Projects/Design Systems/vanta`) — `tokens.css`, `patterns.css`,
and the `ds-bundle` component set with per-component `.prompt.md` files.

Rationale:

1. **A map application is dark**, not "dark-mode-capable." VANTA's `#0A0A0B` void is its only
   mode. Datum Aerospace is light-first with dark secondary, which would mean fighting the
   system on every HUD surface.
2. **"Color is a signal, not decoration" protects the map's color budget.** The canvas needs
   color to carry meaning — critical battery, agent ownership, envelope violation, selection. If
   chrome spends color decoratively, those signals stop reading. VANTA's monochrome discipline
   is a functional constraint the map depends on.
3. **It is directly consumable** — real token files and a component bundle, versus a reference
   document requiring hand-extraction.

**Voice borrowed from Datum Aerospace:** *"Claims carry evidence. A number appears with its test
condition. A status appears with its revision."* This is the correct epistemics for
supervise-by-exception — an agent's order must show its evidence and envelope verdict, not just
its outcome. Also borrowed: Datum's dimension-line callouts for range, altitude, and spacing
readouts.

**Gap to author:** neither system addresses maps or canvas rendering, which is where most of
scdrone's visual surface lives. The following must be designed fresh, derived from VANTA tokens:

- Unit-state color ramp (nominal / degraded / critical / lost)
- Selection and agent-ownership visual language
- Trail, ghost-preview, and formation-slot rendering
- Map-surface contrast rules against satellite and vector basemaps

This is tracked as its own body of work, not assumed covered by the design system.

---

## 7. Port manifest

### 7.1 Near-verbatim (3,556 lines)

| From FLAI | To | Lines | Rationale |
|---|---|---|---|
| `scripts/mavlink-mqtt-bridge.js` | `packages/bridge` | 1,691 | The ARM→GUIDED→TAKEOFF→SET_POSITION_TARGET sequence is hard-won and not worth rediscovering. |
| `lib/formationPositions.ts` | `packages/commands/geometry.ts` | 252 | Correct deterministic geometry. |
| `lib/map/formUpTargets.ts` | `packages/commands/slots.ts` | 157 | Slot assignment. |
| `lib/mqtt-telemetry.ts` | `packages/commands/telemetry.ts` | 347 | Parsing, incl. MQTTX batch format. |
| `lib/llmTools/jsonRecover.ts` | `packages/commander` | 209 | Small-model JSON repair. |
| `lib/advisor/arrivalDetector.ts` | event detectors | 90 | |
| `lib/advisor/advisorLoopGuards.ts` | event detectors | 50 | |
| `lib/deviceStaleness.ts` | event detectors | 39 | |
| `lib/verify/*` | `dispatch()` verify stage | 471 | Order-took-effect confirmation. |
| `lib/swarmSafety.ts` | envelope | 99 | |
| `lib/mavTypeToVehicleClass.ts`, `lib/ardupilot-*-modes.ts` | unit registry | 151 | Domain constants. |

### 7.2 Adapt (2,893 lines in → ~1,300 out)

- `lib/mqtt-gcs-command.ts` (1,155) → `dispatch()`. Most bulk is swarm sequencing the executor
  now owns.
- `lib/swarmFormation.ts` (451) → folds into `plan()`.
- `lib/llmTools/agentLoop.ts` (768) → keeps its shape; llama.cpp specifics move behind the
  provider abstraction.
- `lib/llmTools/contextOptimizer.ts` (322) → ports as-is; measured 38–71% token savings.
- `lib/llmTools/modelFamily.ts` (137), `historyClamp.ts` (60) → provider abstraction support.

### 7.3 Rebuild

- The map: 10,366 lines (`MapWorkspace.tsx` 5,563 + `DeviceMap.tsx` 4,803) → target ~2,000
- Tool registry → generated from `Command`
- Auth → minimal JWT, preserving `lib/auth.ts`'s shape

### 7.4 Left in FLAI's history (recoverable by path, not deleted)

The four AI routes (`/api/map/command`, `/plan`, `/execute`, `/advise`), 26 of 28 `lib/advisor`
files, chat/RAG, model manager (10 routes), HUD/CV, wiki, developer workspace, bridge proxy,
AIoT wizard, connections, controller bindings, flight authorization, POI spreadsheet.

---

## 8. Data model

Six tables, one `init.sql`:

| Table | Purpose |
|---|---|
| `users` | Auth. |
| `units` | Was `devices`; adds `tier`, `vehicle_class`, `mqtt_topic`. |
| `control_groups` | Named selections; replaces `device_swarms` + `device_swarm_members`. |
| `agents` | Delegations: `unit_ids`, `objective`, `state`. |
| `orders` | Audit log: command, `issued_by`, envelope verdict, result. |

`orders` is non-negotiable for the supervisor model: approve-by-exception requires a record of
what was approved, what auto-passed, and what each agent actually did. It is also the primary
tool for answering "why did it do that."

---

## 9. Testing

- **`packages/commands`** carries most of the weight. `geometry`, `plan()`, `check()`, and
  `deconflict()` are pure input→output functions requiring no mocking.
- **Executor** — integration tests against a mock MQTT broker.
- **Agent loop** — recorded-transcript tests, following FLAI's `agentLoop.test.ts` pattern.
- **SITL** — one scripted end-to-end smoke test.
- **No browser E2E in v1.**

---

## 10. Scope boundaries

### v1 includes

RTS core (marquee select, control groups 1–9, right-click move, deterministic formation snap,
ghost preview), commander-agent delegation with event-driven wake, the policy envelope and
approval queue, MapLibre + canvas renderer, MAVLink↔MQTT bridge against ArduPilot SITL, eight-verb
command vocabulary with generated tools, and the VANTA-based UI.

### v1 excludes

Zones, POIs, and rally points; coverage patterns; cloud model providers (abstraction only, one
implementation); real radio hardware; multi-user; AppImage packaging.

### Known tension

Commander agents were scoped into v1 while zones and POIs were scoped out. Objectives must
therefore be purely geometric in v1 — "hold at X," "orbit this point," "screen bearing 090."
This is workable but thinner than the eventual target, and zones returning in v2 is what makes
agent objectives semantically rich.
