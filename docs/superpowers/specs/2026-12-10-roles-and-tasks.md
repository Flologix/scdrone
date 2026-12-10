# Roles, abilities and tasks

*2026-12-10. Extends the architecture in `2026-08-18-scdrone-design.md`.*

## The gap

An SCV knows what it is for. Right-click a mineral field and it mines, carries, returns,
and repeats — nobody plans its route. scdrone's units know nine verbs and nothing about
what they are *for*: every behaviour longer than "go there" is an operator (or an agent)
issuing the next order by hand.

This spec adds the layer that SC2 has and scdrone lacks: **what a unit is** decides **what
it can do**, and what it can do can be a **task** — a long-running behaviour with phases
and progress, not a destination.

## Concepts

```
body (vehicle class)  ─┐
                       ├─→ role(s) ─→ abilities ─→ given a target ─→ task (a job)
loadout (equipment)   ─┘
```

- **Body** — multicopter, rover, fixed-wing. Exists (`vehicles.ts`). Decides *how* it moves.
- **Loadout** — what the unit carries: `camera`, `thermal`, `lidar`, `gripper`, `winch`,
  `sprayer`, `relay`. New: a `loadout` column on `units`. An operator sets it for a plain
  autopilot; a unit with edge AI will declare it in a manifest (below). Decides what the
  unit is *for*.
- **Role** — derived, never stored. A copter with a camera is a surveyor; add a gripper and
  it is also a courier. Deriving it means a role can never disagree with the hardware.
- **Ability** — a verb a role unlocks. It appears on the command card, and is what a smart
  right-click resolves to.
- **Task** — an ability with a target, running. It has a plan (lanes, legs), progress
  (lane 9 of 14), and an end.
- **Map objects** — zones (polygons), and later routes, points of interest and depots.
  Abilities target them *by name*, which is what keeps tasks inside the rule that commands
  carry symbols, never geometry: an agent says "survey North Field", and the planner works
  out every lane.

## Role catalogue

| Role | Needs | Abilities | SC2 analogue |
|---|---|---|---|
| Surveyor | camera, thermal or lidar | **survey** (lawnmower), corridor, structure scan | Observer |
| Courier | gripper or winch | deliver A→B, **shuttle** (loop pickup→drop-off) | SCV |
| Scout | — (any) | patrol, search area (expanding square / sector), investigate | Scout |
| Relay | relay radio | extend link (hold the MANET together) | Pylon |
| Inspector | thermal | inspect structure | — |
| Sentry | camera | guard perimeter, watch sector | Turret |
| Applicator | sprayer | spray area | — |

Common to all: return to base, recharge at a dock, hand over.

**Built in this plan: Surveyor / survey.** The rest are the catalogue the design must
accommodate, not commitments.

## The job, not the drone

A task belongs to the **job**. A survey is 14 lanes; units work them. When a surveyor
drops out — the battery watchdog lands it, a pilot takes it back, it times out — its
unflown lanes go back to the job and the remaining surveyors take them. When a surveyor
finishes its own share it takes lanes from whoever has the most left. This is where a
fleet beats one drone, and it falls out of making the job the unit of state.

## Autocast

In SC2, an autocast ability fires itself when its condition is met (a Medic heals the
wounded nearby; right-click the button to toggle it). Here: a **standing behaviour a unit
performs without an order**, toggled per unit and per ability.

| Ability | Condition | Action |
|---|---|---|
| Lane handover (built) | a surveyor leaves a job | others take its lanes |
| Rejoin | a surveyor is back up after recharging | resumes the job it left |
| Extend link | a unit's link quality falls | relay repositions to the midpoint |
| Return to dock | task done | courier returns to its depot |

Autocast never bypasses the executor: every action it takes is an order through
`Fleet.execute()` (issued as the platform, like the watchdog, or as the task's original
issuer), so it is audited and preempted by the pilot like anything else. Lane handover is
inside the job and needs no new order; the others are future work and get an
`autocast` set on the unit when they land.

## Two tiers, one task definition

The same task value — `{ verb: "survey", zone, alt }` — runs two ways:

- **Waypoint tier** (plain ArduPilot): the Fleet runs the job. Lanes are fed as goto
  setpoints on its tick, held to the envelope each tick like orbit — the compatibility
  shim the thesis predicts.
- **Intent tier** (edge AI): `dispatch()` already publishes an intent-tier unit's command
  as-is on `<prefix>/drone/<sysid>/intent`. The unit plans the lanes itself. Its return
  channel — `task_status` (phase, progress, health) and a retained `manifest` (loadout,
  abilities) — is the next spec; it is also where motor/ESC health belongs.

## Built in this plan

1. **Loadout.** `units.loadout TEXT[]`; MCP `set_loadout`; the roster shows the role.
2. **Zones.** `zones` table (name, polygon). Drawn on the map: `Z`, click vertices,
   Enter (or double-click) to close and name it, Esc to cancel; listed with delete in a
   Zones panel. `get_fleet` lists them for agents. Agents cannot create zones: a zone is a
   polygon, and a model must not author coordinates.
3. **`survey` verb.** `{ verb: "survey"; units; zone; alt? }` (alt defaults to 30 m).
   - `commands/survey.ts` (pure): lanes parallel to the zone's longest edge, spaced from
     the camera footprint at that altitude with 70 % sidelap
     (`2·alt·tan(35°)·0.3` — 12.6 m at 30 m); split into contiguous strips, one per unit;
     each unit flies its strip boustrophedon. `surveyStep()` advances a unit when it
     reaches its waypoint, hands an orphaned strip on, and lets an idle unit take the tail
     of the longest queue.
   - `check()`: every lane end is held to the ceiling and geofence at issue time; units
     without an imaging sensor, and fixed-wing aircraft (lanes need turn-aware
     planning), are refused as `unsupported`.
   - Progress: per unit `active` while working, `arrived` when the job has nothing left
     for it; the order carries `progress: { lanes_done, lanes_total }`.
4. **Smart right-click.** With every selected unit able to survey, right-click inside a
   zone surveys it; anywhere else it is still goto. The ghost preview draws the lanes.
5. **MCP.** `survey` is generated from `commandTools()` like every verb; `zone` is
   resolved by name at the edge, like units.

### Not in this plan

- **Camera triggering.** The pattern is flown; photos are not taken.
  `DO_SET_CAM_TRIGG_DIST` needs a new bridge command handler, and the bridge's command
  section is not changed without a decision. Until then a survey is the flight pattern
  only (or the camera triggers itself onboard).
- Plane surveys, corridor and structure scans, the other roles, the intent-tier
  `task_status`/`manifest` channel, voice ("survey north field").

### Found while building it

Three things the first SITL runs showed, each now covered by a test:

- **A lane is a line, not two points.** The envelope checks waypoints. A unit taken back and
  parked mid-lane at survey height was flown past at 3.3 m with both lane ends clear. Each
  tick now checks the line to every waypoint against every other aircraft, in 3D.
- **Blocked must not mean stuck.** Stopping the whole job on a blocked waypoint left a lane
  unflown; waiting on it forever held a unit until the battery watchdog landed it. A
  blocked unit holds where it is, says why, and skips the lane after 20 s, reported in
  `progress.skipped`.
- **A survey must not launch anything.** Sent to a grounded copter, the bridge's goto
  became a takeoff attempt. `check()` refuses a survey for an aircraft on the ground.

## Acceptance

- Unit tests for lane geometry as properties: every lane is inside the polygon, lanes are
  `spacing` apart, a concave zone yields split lanes, strips do not interleave, handover
  loses no lane and duplicates none.
- `scripts/survey-check.mjs` against SITL: three copters survey a zone; one is taken back
  mid-job and its lanes are flown by the others; the order finishes with every lane done.
