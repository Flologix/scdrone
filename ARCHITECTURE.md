# scdrone — Architecture

How the system is built and why. For design *decisions* and their rationale, see
`docs/superpowers/specs/2026-08-18-scdrone-design.md`; this document describes what
actually exists.

**Status:** Plans 1–3 complete. 4,106 lines of source, 2,773 lines of tests, 318 tests.
The map (Plan 4) is planned but not built.

---

## 1. What the system does

An operator selects drones on a map and gives them orders. A language model can give the
same orders through the same path. Every order is checked against a safety envelope
before anything reaches an aircraft, and every order is recorded.

```
      pilot gesture ─┐
                     ├─► Command ─► check ─► dispatch ─► MQTT ─► MAVLink ─► aircraft
      LLM tool call ─┘                │
                                      └─► orders table (audit)
```

The single most important structural property: **there is exactly one execution path.**
A mouse click and a model's tool call produce the same `Command` value and travel the
same route. Adding a second path would mean adding a second executor, which is a visible
thing to reject in review. The predecessor project accumulated four parallel AI pipelines
by never making that explicit.

---

## 2. Process topology

Three processes of ours, plus the broker and the database.

```
 browser (map) ──HTTP──┐
                       ▼
 MCP agent ──HTTP──► Next.js apps/web ── Fleet ── executeOrder()
 (Claude Code,         │  /api/command, /api/mcp, /api/orders/<id>
  Marv, …)             │
                       ▼
           ┌───────────────────────────────┐
           │    MQTT broker (mosquitto)    │◄──── bridge ◄──── ArduPilot
           └───────────────────────────────┘     UDP :14550 or serial
                       │
             ┌─────────┴─────────┐
             │    PostgreSQL     │
             └───────────────────┘
```

Agents are external. There was an in-process commander (a local 7B on vLLM); it was
removed in favour of an MCP endpoint, so any agent that speaks MCP can fly the fleet and
the platform's job narrows to what it is actually for — execution, safety, tracking.

Ports are offset so scdrone runs alongside a live FLAI stack: **Postgres 5433, MQTT 1884,
MQTT-over-WebSocket 9002, web 3210.**

### Telemetry is a broadcast, not a request

The bridge publishes vehicle state to `telemetry/drone/<sysid>`. Both the server and (in
Plan 4) the browser subscribe to that same topic. Nobody polls, and the map sees exactly
what the planner sees, at the rate the vehicle reports.

### SITL needs MAVProxy in the loop

```
arducopter → udp:14551 → mavproxy.py → udp:14550 → bridge
```

The bridge is a **pure listener** — it never emits a GCS heartbeat and never requests
data streams. ArduPilot only streams `GLOBAL_POSITION_INT` once a GCS asks for it, so a
direct UDP link yields nothing but HEARTBEAT and TIMESYNC. MAVProxy is what makes the
request. This is inherited behaviour from the ported bridge and is deliberate.

---

## 3. Packages

```
packages/
  commands/   1,489 lines   pure core          zero runtime dependencies
  runtime/      608 lines   I/O layer          mqtt, pg
  bridge/     1,924 lines   MAVLink ↔ MQTT     mqtt, node-mavlink
apps/
  web/           55 lines   HTTP + (Plan 4) map
```

The dependency direction is strictly one-way:

```
web ──► runtime ──► commands
              └──────────┘
bridge (independent — speaks only MQTT and MAVLink)
```

### `@scdrone/commands` — the pure core

**Zero runtime dependencies. No I/O, no clock, no randomness.** This is a permanent
constraint, not a current state.

That purity buys two things that shape everything else: it is the entire testable surface
for correctness (input → output, no mocking anywhere), and the browser can run the
*identical* planner the server uses to dispatch — which is what makes a trustworthy ghost
preview possible rather than an approximation of one.

| Module | Lines | Responsibility |
|---|---|---|
| `vec3` | 37 | Vector arithmetic. East-North-Up, right-handed. |
| `geodesy` | 64 | Spherical primitives — distance, bearing, projection. |
| `frame` | 75 | ENU tangent frame. The only place the sphere meets the vectors. |
| `formations` | 56 | The shape catalogue and natural-language aliases. |
| `formationOffsets` | 98 | Formations as 3D body-frame offsets. |
| `formationGeometry` | 56 | 2D wrapper over the offsets, retained for ground-only callers. |
| `hungarian` | 86 | Min-sum assignment solver. **Not exported.** |
| `slots` | 84 | Drone → slot matching. Non-crossing. |
| `world` | 90 | The world snapshot the planner reads. |
| `command` | 78 | The eight-verb vocabulary. |
| `plan` | 157 | Command → per-unit targets. Pure. |
| `envelope` | 165 | The safety gate. |
| `cpa` | 45 | Closest point of approach. |
| `deconflict` | 115 | Ownership arbitration and conflict prediction. |
| `tools` | 188 | LLM tool schemas, generated from the `Command` union. |
| `telemetry` | 99 | Bridge JSON → typed sample. Pure, so the browser can use it. |

### `@scdrone/runtime` — the I/O layer

Everything that touches the world. Owns MQTT, Postgres, and the clock.

| Module | Lines | Responsibility |
|---|---|---|
| `config` | 59 | The only place `process.env` is read. |
| `db` | 26 | `pg` pool. No ORM. |
| `registry` | 57 | Unit records: addressing and capability tier. |
| `telemetryCache` | 47 | Live samples by sysid. |
| `worldSnapshot` | 42 | Registry + cache → a `WorldState` for the planner. |
| `mqttClient` | 64 | Publisher behind an injectable interface. |
| `dispatch` | 137 | Targets → MQTT. The capability-tier branch lives here. |
| `orders` | 56 | The audit log. |

### `@scdrone/bridge` — MAVLink ↔ MQTT

Ported near-verbatim from the predecessor project. **Do not modify its command
handlers.** Those 1,691 lines encode empirically-derived ArduPilot behaviour: Copter
rejecting `DO_REPOSITION`, position-target repeat bursts, mode-settling delays, arm-wait
races, takeoff cooldowns. They are months of SITL debugging compressed into timing
constants, not style.

It currently differs from the original by six hunks — a header comment, the broker port,
neutering its direct database writes, and publishing the velocity vector. Verify with:

```bash
diff <(sed 's/[[:space:]]*$//' ../FLAI_GCS_Version/frontend/scripts/mavlink-mqtt-bridge.js) \
     <(sed 's/[[:space:]]*$//' packages/bridge/src/bridge.js)
```

---

## 4. The command vocabulary

Eight verbs. This is the orchestration protocol — the wire format for "what the operator
wants." Everything else either produces commands or consumes them.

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

Three rules govern it:

**Every command names its units explicitly.** No ambient "current selection". This is
what lets a mouse gesture and a tool call be indistinguishable to everything downstream —
neither has privileged access to hidden state.

**Commands carry symbols, never computed geometry.** `form_up` carries `shape: "wedge"`;
the planner computes the slot coordinates. A model *cannot* emit a slot coordinate,
because no field accepts one. Correctness is enforced by the type system rather than by
prompting.

**Derived values are not parameters.** There is no `bearing_deg` and no `spacing_m` —
bearing comes from centroid→destination, spacing from vehicle class. Every parameter
removed is a hallucination surface removed. The predecessor's equivalent had nine.

### The LLM tool surface

Eight tools, generated from the `Command` union so they cannot drift from what the system
can actually do. The whole payload is **3,886 characters** — about 970 tokens.

For comparison, the predecessor exposed 23 tools totalling ~22,500 characters, and its own
source comments record that tool schemas consumed roughly 84% of a small model's prompt.
It needed a subsystem to dynamically select subsets. Eight small schemas simply fit.

---

## 5. Execution

```
Command ──► plan()   pure    ──► UnitTarget[] ──► check()   pure  ──► verdict
                                                                │
                                                    pass ───────┴──► dispatch()  I/O
```

### `plan()` — the pure half

Resolves a command into per-unit targets. Reads a world snapshot, performs no I/O, reads
no clock. Two consequences the architecture leans on:

- It is the entire testable surface for formation correctness.
- The browser calls it to draw a ghost preview of exactly where units will land before
  the operator commits — using the same code the server will use to dispatch.

`goto` translates the group by the centroid→destination delta, preserving the arrangement
the operator can already see. It does **not** rearrange; `form_up` is the verb that
rearranges. A move order that silently reshuffles your units erodes trust in the tool.

### `check()` — the safety gate

Code, not prompt text. A hallucinating model can propose an order that flies through the
ceiling; it cannot make one pass this function. Every order goes through it regardless of
origin — pilot orders skip the approval queue but still hit hard limits.

```ts
type Envelope = {
  home; geofenceRadiusM; altCeilingM; altFloorM;
  minSpacingM; batteryReservePct; maxUnitsPerAgent;
}
```

Three verdicts:

| Verdict | Meaning |
|---|---|
| `pass` | Dispatch it. Carries the resolved targets. |
| `violate` | Refuse. The message is written to be fed back to a model as correctable tool output. |
| `exceeds-authority` | Legal but beyond delegated authority — queue for a human. |

A planner error (unknown unit, missing position) is returned as a `violate` rather than
thrown, so a model that names a nonexistent drone gets told why and can retry.

Notably, an order for a unit with no telemetry fails at planning before any envelope rule
runs. The effect is that **you cannot command an aircraft you cannot see** — if telemetry
is dead the vehicle may be lost or compromised, and refusing outright beats reasoning
about its altitude.

### `dispatch()` — the I/O half

Targets → MQTT. This is where the capability-tier branch lives:

```
intent-tier unit accepting this verb  →  publish the Command as-is
                                          (the unit's own edge AI resolves it)
everything else                       →  publish the resolved waypoint
```

Every unit today is waypoint-tier, so the intent branch is nearly dead code. It exists
because commands stay intent-shaped on the wire, which makes a future edge-AI vehicle a
new branch rather than a new protocol. That is the whole "orchestration layer for units
that think for themselves" bet, in about eight lines.

`takeoff` publishes ARM, waits 450 ms, then TAKEOFF — ArduPilot will not climb while
disarmed, and the bridge's takeoff handler waits for the armed flag but never sets it.
A failed publish to one unit is recorded and the rest continue; one unreachable vehicle
must not ground the group.

---

## 6. The kinematic model

Units carry **position and velocity** as vectors in a local East-North-Up tangent frame.

```
LatLng + alt  ──toENU──►  Vec3 {e, n, u} metres
                              │
                    all geometry happens here — rotations compose,
                    offsets add, separation is a vector norm
                              │
Vec3  ──fromENU──►  LatLng + alt
```

The sphere is touched exactly twice. Everything between is linear algebra, which is the
entire reason the frame exists.

**Frames anchor per-operation at the group centroid**, keeping the linearisation error
small: under 5 cm at formation scale, under 0.5 m at 5 km. Both are pinned by tests.

**MAVLink reports NED** (north, east, *down*). The flip to ENU — `u = -down` — happens
exactly once, at the parse boundary in `runtime/telemetry.ts`.

**Velocity is an input to planning, never an output.** ArduPilot's GOTO path commands
position only, so `UnitTarget` stays positional and the dispatch wire format is unchanged.
Velocity enriches what the planner *knows*, not what it *sends*.

### Formations

Nine shapes, expressed as `Vec3` offsets in a body frame (`e` = right, `n` = forward,
`u` = up). Eight are level; `stack` separates purely vertically — one ground position,
layered by altitude — which the previous flat model could not express at all.

Slot assignment uses **min-sum matching on true distance**. In 2D Euclidean space the
minimum-total-cost matching is provably non-crossing: if two assigned paths crossed,
swapping them would reduce total cost by the triangle inequality. So aircraft
transitioning between formations never fly through each other.

That guarantee depends on the cost being a *metric*. Minimising squared distance is a
different optimum with no such property — measured over 2,000 transitions, squared cost
produced 592 crossings and true distance produced none. The predecessor project had this
bug for its entire life, with a comment above it asserting the guarantee.

### Conflict prediction

With velocity available, closest point of approach turns deconfliction from reporting
into prediction:

```
t = −(Δp · Δv) / (Δv · Δv)     clamped to [0, horizon]
d = ‖Δp + Δv·t‖
```

Why this matters — five scenarios, ranked by present separation:

| scenario | now | closest | when |
|---|---|---|---|
| parallel, 50 m apart | 50 m | 50.0 m | — |
| stacked, one climbing | 50 m | **0.0 m** | 10 s |
| head-on, 400 m apart | 400 m | **0.0 m** | 20 s |

Present separation ranks the danger *backwards*: the safest pair and a collision look
identical, and the most urgent case looks like the least. This is exactly the reasoning
an individual aircraft cannot do about its neighbours — it is the central-coordination
argument for the platform existing, and it is three lines of vector algebra.

**Predictions warn; they do not block.** Straight-line extrapolation over turning aircraft
produces false positives, and a predictor that cries wolf gets ignored. The signal earns
veto power by being right first.

---

## 7. Data model

Two tables. Raw SQL via `pg`, no ORM. `db/init.sql` is rebased rather than migrated — the
project is pre-release.

**`units`** — who exists, how to reach them, what they accept.

| column | notes |
|---|---|
| `id` | UUID. What the API and commands speak. |
| `name`, `vehicle_class` | `multicopter` / `rover` / `fixed_wing` |
| `tier` | `waypoint` or `intent` — the edge-AI hook |
| `intent_verbs` | verbs an intent-tier unit accepts directly |
| `sysid` | MAVLink system id. What the bridge speaks. |

**`orders`** — the audit log. Non-negotiable for supervise-by-exception: it records what
was approved, what auto-passed, and what each agent actually did. It is also the primary
tool for answering "why did it do that" after a flight.

Every order lands here — including refusals, with the violated rule.

Order *progress* — sent, accepted, arrived, rejected — is tracked in memory by the Fleet
(`packages/runtime/src/fleet.ts`) from autopilot acks and telemetry, and served at
`/api/orders/<id>`. The audit log records what was decided; the Fleet records what happened.

---

## 8. Testing

318 tests, 2,773 lines. Roughly two lines of test per three of source.

Most of the weight sits in `packages/commands`, because it is pure — `plan()`, `check()`,
`deconflict()`, and the geometry are input→output functions requiring no mocking at all.

**Three regression nets** guard behaviour that flies real aircraft:
`formationGeometry.test.ts`, `plan.test.ts`, `envelope.test.ts`. They were written before
the refactors that later moved underneath them. If one breaks, the refactor is wrong.

**The acceptance tests are flights.** Unit tests say the code does what the tests say;
these say the aircraft does what the operator asked.

- `scripts/sitl-smoke.mjs` — one aircraft, five stages, the chain end to end.
- `scripts/motion-check.mjs` — every verb with every aircraft at once, each measured
  against the plan: arrival within 2.5 m, headings within 10°, orbit actually circling,
  followers on station, halt actually stopping, and closest approach over the whole run.
- `scripts/mcp-check.mjs` — a real MCP client flies the fleet through `/api/mcp`,
  including a second agent being refused and the pilot taking a unit back.

---

## 9. Design constraints worth knowing

**`packages/commands` has zero runtime dependencies.** Permanent. If something appears to
need one, the design is wrong.

**Exhaustive switches have no `default` branch.** Adding a formation or a verb without
implementing its geometry or its plan branch is a *compile error*, not a runtime
surprise. Verified by deliberately adding a bogus formation and confirming `tsc` fails.

**Missing data errs toward asking a human.** Unknown battery reads as 0%. Stale telemetry
yields a null position and zero velocity, so a unit we have lost contact with neither
appears healthy nor flies a phantom trajectory into the conflict predictor. Unknown
altitude counts as co-altitude in deconfliction. The system's silence never reads as
permission.

**The pilot always preempts; agents never do.** Every unit belongs to the latest order
that reached it, so a pilot order simply supersedes an agent's — orbit and follow
included. An agent naming a unit another agent is flying is refused before anything is
sent. Two rules eliminate operator-versus-agent and agent-versus-agent contention.

---

## 10. What is not built

| | |
|---|---|
| Zones, POIs, coverage patterns | Deferred; they would give agents richer objectives than geometry. |
| A live aircraft | Verified against SITL only. The bridge already has a serial mode for a telemetry radio. |
| `control_groups` table | Groups are client-side (1–9) for now. |
| Multi-user, AppImage packaging | Not yet. |

The basemap currently uses Esri satellite tiles, which requires internet and is at odds
with the eventual offline-AppImage goal. It is isolated behind a single file
(`apps/web/src/map/style.ts`) so swapping in a local `.pmtiles` pack touches nothing else.
