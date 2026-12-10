# scdrone documentation

scdrone is fleet command for drones: an RTS-style map for flying fleets of ArduPilot
aircraft, an MCP server so AI agents can fly them with the same commands, and spoken
orders for an operator's hands-free HUD — with one safety envelope over all three.

> **Experimental.** Everything here is tested against ArduPilot SITL (simulated copters).
> It has not yet flown a real aircraft. Read [Safety](guide/safety.md) before it does.

## Guides — using scdrone

| | |
|---|---|
| [Getting started](guide/getting-started.md) | Install the desktop app, or run it from source or Docker. Fly your first simulated drone. |
| [Connecting aircraft](guide/connecting-aircraft.md) | USB flight controllers, SiK/LoRa radios, Wi-Fi bridges, MANET mesh radios, simulators. |
| [Flying](guide/flying.md) | The map: selecting, control groups, moving, formations, takeoff and landing, approvals. |
| [Roles, zones and surveys](guide/tasks.md) | What a unit carries decides what it can do. Draw a zone, right-click it with surveyors. |
| [Spoken orders](guide/voice.md) | Push-to-talk voice commands — what you can say, and how confirmation works. |
| [Agents and MCP](guide/agents.md) | Let Claude, Marv or any MCP client set up and fly the fleet. |
| [Safety](guide/safety.md) | The envelope, approvals, the battery watchdog, link loss, and autopilot failsafes. |
| [Troubleshooting](guide/troubleshooting.md) | When an aircraft will not connect, arm, or obey. |

## Reference

| | |
|---|---|
| [MCP tools](reference/mcp-tools.md) | Every tool an agent gets, with arguments and results. |
| [HTTP API](reference/http-api.md) | Every endpoint the map and scripts use. |
| [Configuration](reference/configuration.md) | Environment variables, ports, data locations. |

## Internals

| | |
|---|---|
| [Architecture](architecture.md) | How the pieces fit: one executor, the pure core, the desktop process model. |
| [Development](development.md) | Building, testing, the SITL acceptance scripts, packaging the app. |

The original design spec and per-phase implementation plans are in
[`superpowers/`](superpowers/specs/2026-08-18-scdrone-design.md) — historical, and partly
superseded (the in-process commander, for instance, was replaced by MCP).
