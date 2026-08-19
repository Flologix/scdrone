# scdrone

An orchestration layer for fleets of drones and robots, driven through an RTS-style map
interface.

Two halves to the thesis:

1. **Direct control should feel like an RTS.** Marquee-select units, control groups,
   right-click to move, snap into formations. The interaction model is StarCraft, not a
   waypoint-list ground control station.
2. **Agents are commanders you delegate to.** Hand a group of units an objective; the agent
   owns them and issues orders until relieved. The human supervises by exception.

The long-term bet is that units carry their own edge AI, so the platform's durable job is
**intent distribution, deconfliction, and human oversight at scale**. Waypoint resolution is
a compatibility shim for units that cannot yet think, not the main path.

Flies real aircraft today via MAVLink, verified end to end against ArduPilot SITL.

---

## Quick start

Requires Docker, Node 22+, and — for the simulator — a built
[ArduPilot SITL](https://ardupilot.org/dev/docs/sitl-simulator-software-in-the-loop.html).

```bash
npm install
cp .env.example apps/web/.env.local

./scripts/dev-up.sh          # postgres, MQTT, bridge, commander, model, web
./scripts/sitl-up.sh         # simulated aircraft + its mandatory MAVProxy relay
node scripts/sitl-smoke.mjs  # proves HTTP → envelope → MQTT → MAVLink → vehicle
```

Then open <http://127.0.0.1:3210>.

Agent delegation additionally needs a local model served on an OpenAI-compatible endpoint;
`scripts/vllm-up.sh` sets one up. `node scripts/commander-smoke.mjs` is the six-stage
acceptance test for that half.

Ports are deliberately offset (Postgres 5433, MQTT 1884, web 3210) so scdrone runs
alongside another stack without colliding.

---

## Architecture

```
packages/
  commands/   pure core — vocabulary, geometry, plan(), envelope, deconfliction. Zero deps.
  runtime/    I/O layer — MQTT, Postgres, telemetry cache, dispatch, executeOrder
  bridge/     MAVLink ↔ MQTT
  commander/  agent runtime — the only long-lived agent process
apps/
  web/        Next.js — API routes and the map
```

Three properties hold the design together:

**One command vocabulary.** Nine verbs. Both the mouse and the language model emit the same
`Command` values into the same executor, so a gesture and a tool call are indistinguishable
downstream.

**One executor, two callers.** `executeOrder()` is the only path from a command to an
aircraft — the web route calls it for pilot gestures, the commander calls it for agent tool
calls. It is a function rather than a convention because a second caller would otherwise
re-implement `check → dispatch → log` in good faith, and the divergence would be invisible.

**Pure / impure split.** `plan(command, world) → UnitTarget[]` is pure and does all the
geometry; `dispatch(targets)` does the I/O. That split is why the browser can draw a ghost
preview of exactly where units will land using the *identical* function the server
dispatches with.

Safety is code, not prompt: every order passes a policy envelope — altitude ceiling,
geofence, minimum spacing, battery reserve — whoever issued it. Orders beyond delegated
authority queue for operator approval rather than being refused.

---

## Status

| Plan | State |
|---|---|
| 1 — `packages/commands` | ✅ pure core: vocabulary, geometry, `plan()`, envelope, deconfliction |
| 2 — bridge + dispatch | ✅ a `curl` flies a SITL drone end to end |
| 3 — kinematic model | ✅ 3D position + velocity, CPA prediction |
| 4 — map + renderer | ✅ marquee select, control groups, right-click move, ghost preview |
| 5 — commander runtime | ✅ delegation, event-driven wake, approval queue, ownership halos |

491 tests. `docs/superpowers/specs/` holds the design spec, `docs/superpowers/plans/` one
implementation plan per phase.

---

## Known limits

Measured, not assumed — see `CLAUDE.md` for detail:

- The agent picks verbs and parameters well but is **unreliable at judging when an objective
  is complete**. A repeat breaker stops it after it answers the same event with the same
  order twice; without that, one relative objective flew a simulated aircraft 493 m
  downrange over five individually-legal orders.
- Objectives must name a **fixed** reference. "Fly 90 m north and hold" works; "move 80 m
  north of where you are now" is satisfied by no position at all.
- Small models **cannot compute destination coordinates** — hence the symbolic `move` verb,
  which takes a bearing and a distance and lets `plan()` do the geodesy.
- Touch devices can view the map but not operate it: pan is bound to the middle mouse button
  and the move order to right-click.

## License

Unlicensed / all rights reserved.
