# Architecture

## The packages

```
packages/
  commands/   the pure core — the command vocabulary, plan(), the safety envelope,
              geometry, formations, the voice grammar. Zero runtime dependencies, no I/O.
  runtime/    I/O — the Fleet, executeOrder(), dispatch, the database, MQTT, telemetry.
  bridge/     MAVLink ↔ MQTT. A near-verbatim port of hard-won ArduPilot behaviour.
  link/       MAVLink connections (serial, UDP, TCP), acting as the ground station.
apps/
  web/        Next.js: the map, the HTTP API, the MCP endpoint, voice.
  desktop/    the one-command launcher, and the Electron app around it.
```

## An order's path

Every order — a right-click, a spoken word, an agent's tool call, an approval — takes this
one path. There is no second pipeline, by construction: a second caller of the safety
check would drift from the first without anyone noticing.

```
 mouse / voice ──► POST /api/command ─┐
 agent (MCP)   ──► /api/mcp ──────────┼──► Fleet.execute()
 approval      ──► /api/approvals ────┘        │
                                               ▼
                                   executeOrder():  check  →  dispatch  →  log
                                     (the envelope)  │        (audit row,
                                                     │         refusals too)
                                                     ▼
                                      MQTT  gcs/commands/drone/<sysid>/<verb>
                                                     │
                                                bridge (MAVLink)
                                                     │
                                       link service ─ radio ─ aircraft
```

The **Fleet** (`runtime/src/fleet.ts`) adds what happens after dispatch:

- **Progress**, per unit, decided from telemetry and autopilot acknowledgements — never by
  a model: sent → accepted → arrived, or rejected / refused / queued / superseded / timeout.
- **Continuous orders**: orbit and follow re-issue setpoints every second, each re-checked
  against the hard limits.
- **Ownership**: the latest order owns a unit, so the pilot always preempts; two agents
  cannot fly one aircraft.
- **The battery watchdog**: lands airborne aircraft below the reserve.

## Three rules for commands

- **Every command names its units.** No ambient selection — a gesture and a tool call are
  indistinguishable downstream.
- **Commands carry symbols, not computed geometry.** `form_up` says `wedge`; the planner
  computes slots.
- **Derived values are not parameters.** No `spacing_m`. Every removed parameter is a
  removed way to hallucinate. `move` takes a bearing and distance because a small model
  measurably could not compute coordinates — the same reason voice uses a grammar.

## Pure and impure

`plan(command, world) → targets` is pure and lives in `commands`; `dispatch` does the I/O.
That is why the browser draws the move preview with the identical function the server
dispatches with, and why the safety envelope and the voice grammar are exhaustively
testable.

## Two ways to run

| | Docker / dev | Desktop |
|---|---|---|
| Database | Postgres | PGlite, in the web process |
| MQTT broker | Mosquitto | Aedes, in the launcher |
| MAVLink relay | MAVProxy | `packages/link` |
| Aircraft seeded | SITL-1..8 | none — they register themselves |

Same code above those lines. `DATABASE_URL=pglite:///dir` selects PGlite; the runtime sees
the same `query()` either way.

## The desktop process model

```
Electron main (window, menu, quit)
  └─ flight stack: local.js on Electron's own Node
       ├─ MQTT broker (Aedes)                    in-process
       ├─ link service (packages/link)           in-process
       ├─ bridge                                 child, own process group
       └─ web server (Next standalone + PGlite)  child, own process group
```

The flight stack is a separate process from the window **on purpose**: with it in the main
process, a stalled window stopped the broker accepting connections — and a stopped ground
station heartbeat trips a real aircraft's failsafe. It exits when its stdin closes, which
happens however the app ends, so nothing outlives the app holding the ports.

## The link service

It is the ground station on the MAVLink side: opens each connection, sends a heartbeat
every second, asks each autopilot it hears to stream telemetry at 4 Hz (ArduPilot sends
position only when asked), and relays every frame through one UDP socket to the bridge —
which keeps one return address. Commands from the bridge go to the connection their target
aircraft was last heard on. Controlled over MQTT (`scdrone/links/*`); the list of
connections lives in the database.

## The bridge

`packages/bridge/src/bridge.js` is a near-verbatim port of 1,691 lines from the predecessor
project. Its command sequences — Copter rejecting `DO_REPOSITION`, position-target repeat
bursts, mode-settling delays, arm-wait races — are months of SITL debugging. **Its command
handlers are not modified**; telemetry-path additions are fine.

## Voice

Push-to-talk audio → Whisper (tiny.en, in a Web Worker on the ONNX WASM runtime) → text →
`parseUtterance()` (a grammar, in `commands`) → a Command → the page's normal send path.
The model and runtime are served by the app, so it works offline.

## Further reading

`CLAUDE.md` at the repository root is the dense engineering notebook: measured SITL facts,
dev-server gotchas, and the reasons behind each rule. The original design is in
[`superpowers/specs/`](superpowers/specs/2026-08-18-scdrone-design.md).
