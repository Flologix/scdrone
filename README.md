<p align="center"><img src="docs/images/scdrone-banner.png" alt="scdrone, fleet command for drones: a pixel-art quadcopter next to the SCDRONE wordmark"></p>

# scdrone

An orchestration layer for fleets of drones and robots, driven through an RTS-style map
interface.

Two halves to the thesis:

1. **Direct control should feel like an RTS.** Marquee-select units, control groups,
   right-click to move, snap into formations. The interaction model is StarCraft, not a
   waypoint-list ground control station.
2. **Agents fly through MCP.** Any agent that speaks the Model Context Protocol — Claude
   Code, Marv, your own — connects to `/api/mcp` and gets the same ten verbs the mouse
   has, plus an answer to "did it happen?". The human supervises by exception and can take
   any unit back at any time.

The long-term bet is that units carry their own edge AI, so the platform's durable job is
**intent distribution, deconfliction, and human oversight at scale**. Waypoint resolution is
a compatibility shim for units that cannot yet think, not the main path.

Flies real aircraft today via MAVLink, verified end to end against ArduPilot SITL.

---

**Documentation:** [the scdrone library](docs/README.md) — getting started, connecting
aircraft, flying, spoken orders, agents, safety, and full references for the MCP tools,
HTTP API and configuration.

## Quick start

Needs only Docker. Three simulated ArduPilot copters included. (Verified on Linux x86_64;
macOS and Windows should work through Docker Desktop but have not been tried yet.)

```bash
git clone https://github.com/Flologix/scdrone.git && cd scdrone
docker compose up -d --wait     # first run builds the images (a few minutes)
```

`--wait` returns once the copters can actually arm (about 50 s from a cold start). Open
<http://localhost:3210> (or `http://<this machine>:3210` from another computer). On the map:
left-click or drag selects, right-click moves, middle-drag pans, and the bottom bar has
takeoff, halt, land and the formations. A mouse is required; touch is view-only.

Prove it works, from inside the running stack:

```bash
docker compose exec web node scripts/motion-check.mjs   # every verb, measured — 12/12
docker compose exec web node scripts/mcp-check.mjs      # an MCP client flies the fleet — 12/12
```

`SITL_COUNT=5 docker compose up -d --wait` flies more copters (up to 8 are registered).
`docker compose down` stops everything; add `-v` to also wipe the database. On Apple
Silicon the simulator runs under x86 emulation, so it is slower to boot.

A real aircraft or `scripts/virtual-drone.mjs` can send MAVLink to UDP 14550 on the
Docker host. Stop the `sitl` service first (`docker compose stop sitl`): the bridge
replies to whichever relay spoke last, so two relays fight over it.

### Without Docker: one command, real hardware

Needs only Node 22+. No Postgres, no MQTT broker, no MAVProxy — the database is PGlite
(Postgres compiled to WASM) and the broker and MAVLink relay run inside the launcher.
This is what the desktop app runs.

```bash
npm install && npm run build -w @scdrone/web
npm start -w @scdrone/desktop        # → http://127.0.0.1:3210
```

Open **Fleet → Connections** and pick how the aircraft is reached:

| Hardware | Connection |
|---|---|
| Flight controller over USB, SiK / LoRa telemetry radio | the serial port (`/dev/ttyUSB0`, `COM3`) and its baud — 57600 for SiK, 115200 for USB |
| MANET / mesh IP radio, Wi-Fi bridge sending UDP | **Network / MANET radio** — listens on UDP 14550 |
| Wi-Fi bridge serving TCP, a SITL instance | `tcp:host:port` |

Each aircraft registers itself on its first heartbeat (give each a unique
`SYSID_THISMAV`). Data lives in `~/.local/share/scdrone` (Linux), `~/Library/Application
Support/scdrone` (macOS) or `%APPDATA%\scdrone` (Windows); `SCDRONE_DATA_DIR` overrides.
The ports are the Docker stack's, so stop that first. On Linux, a serial port needs your
user in the `dialout` group.

#### Spoken orders

Hold **V**, say the order, let go — "all units take off to twenty metres", "group two move
north two hundred", "group one form wedge", "aircraft three orbit falcon one". Halt and
land go out at once; anything else is read back and sent on "confirm" (or Enter), dropped
on "cancel" (or Esc). Speech-to-text is Whisper (tiny.en) running in the app itself —
offline, no cloud — and the words become commands through a fixed grammar, not a language
model: instant, predictable, and the same safety checks as a mouse order. The voice bar
also takes typed orders.

#### As a desktop app

```bash
npm run dist -w @scdrone/desktop     # → apps/desktop/build/dist/scdrone-<version>-x86_64.AppImage
```

The same stack in an Electron window. It bundles its own Node, so the installed app needs
nothing else. The flight stack runs as a separate process from the window, so a frozen
UI never stops the link to the aircraft, and it shuts down with the app however the app
ends. Linux AppImage is built and tested; the macOS (`dmg`) and Windows (`nsis`) targets are
configured but must be built on those systems, and are not yet tried.

### Development setup

For working on the code: Docker for Postgres and MQTT, the bridge and `next dev` on the
host, and a local [ArduPilot SITL](https://ardupilot.org/dev/docs/sitl-simulator-software-in-the-loop.html).
Needs Node 22+.

```bash
npm install
cp .env.example apps/web/.env.local

./scripts/dev-up.sh            # postgres + MQTT in Docker; bridge and web on the host
./scripts/sitl-up.sh 3         # three simulated aircraft + the mandatory MAVProxy relay
node scripts/sitl-smoke.mjs    # proves HTTP → envelope → MQTT → MAVLink → vehicle
node scripts/motion-check.mjs  # every verb, every aircraft, measured against the plan
node scripts/mcp-check.mjs     # an MCP client flies the fleet
```

Then open <http://127.0.0.1:3210>. Don't run this alongside the all-in-Docker stack: they
use the same ports.

### Connecting an agent

```bash
claude mcp add --transport http scdrone http://127.0.0.1:3210/api/mcp
```

Tools: `get_fleet` (every aircraft, the safety envelope), `get_order` (per-unit progress),
and one per verb — `takeoff`, `goto`, `move`, `form_up`, `orbit`, `follow`, `look_at`, `survey`,
`halt`, `land`. Every verb takes an optional `wait_s` to reply only once the order has
finished. Setup tools let an agent get aircraft ready without anyone typing a port name:
`list_connections`, `connect` (with `wait_s`, until aircraft answer), `disconnect`
(refused while an aircraft on that link is airborne), `add_aircraft`, `rename_aircraft`, `set_loadout`
and `preflight` (go/no-go per aircraft, each failed check with its reason). Agents cannot
change the safety limits — that stays an operator act. Units can be named (`"SITL-1"`) rather than given by id. Set
`SCDRONE_MCP_TOKEN` whenever port 3210 is reachable from anywhere but localhost.

### SITL without building ArduPilot

`sitl-up.sh` wants `$ARDUPILOT/build/sitl/bin/arducopter` and the default params. A
prebuilt binary is enough:

```bash
A=~/Projects/ardupilot-sitl; mkdir -p $A/build/sitl/bin $A/Tools/autotest/default_params
curl -fsSLo $A/build/sitl/bin/arducopter https://firmware.ardupilot.org/Copter/stable/SITL_x86_64_linux_gnu/arducopter
curl -fsSLo $A/Tools/autotest/default_params/copter.parm https://raw.githubusercontent.com/ArduPilot/ardupilot/master/Tools/autotest/default_params/copter.parm
chmod +x $A/build/sitl/bin/arducopter
python3 -m venv ~/.local/share/mavproxy-venv && ~/.local/share/mavproxy-venv/bin/pip install mavproxy future
ARDUPILOT=$A ./scripts/sitl-up.sh 3
```

Ports are deliberately offset (Postgres 5433, MQTT 1884, web 3210) so scdrone runs
alongside another stack without colliding.

---

## Architecture

```
packages/
  commands/   pure core — vocabulary, geometry, plan(), envelope, deconfliction. Zero deps.
  runtime/    I/O layer — MQTT, Postgres, telemetry cache, dispatch, executeOrder
  bridge/     MAVLink ↔ MQTT

apps/
  web/        Next.js — API routes and the map
```

Three properties hold the design together:

**One command vocabulary.** Nine verbs. Both the mouse and the language model emit the same
`Command` values into the same executor, so a gesture and a tool call are indistinguishable
downstream.

**One executor, two callers.** `executeOrder()` is the only path from a command to an
aircraft — the web routes call it, via the Fleet, for pilot gestures, approvals and agent tool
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
| 5 — commander runtime | built, then removed in favour of MCP |
| 6 — live link | ✅ order tracking, continuous orbit/follow, autopilot acks and reasons, MCP endpoint |

Every verb is verified in SITL with three aircraft by `scripts/motion-check.mjs`: arrival
within 0.8 m of the plan, headings within 8°, orbit circling at 5 m/s within 5 m of the
ring, followers holding station behind a moving leader, halt stopping the group, closest
approach never under the minimum spacing. `docs/superpowers/` holds the original design
spec and one implementation plan per phase.

---

## Before a real aircraft

1. Give it a unique `SYSID_THISMAV`, and add it at `/fleet` with that sysid.
2. Set `FS_GCS_ENABLE` on the aircraft. The platform tracks a lost link — orders go
   `stale`, new orders for a unit it cannot see are refused — but only the autopilot can
   bring a blind aircraft home.
3. Move the site envelope (home, geofence, ceiling) to the real field at `/fleet`.
4. `./scripts/live-up.sh /dev/ttyUSB0:57600` (or the aircraft's UDP/TCP endpoint).
5. `node scripts/link-check.mjs` — telemetry-only go/no-go. Then `--commands` to prove the
   uplink with a no-motion command while it is disarmed on the ground.
6. First flight: `takeoff` to a low altitude, `halt`, `land`. Then the rest.

## Known limits

- **Verified in SITL only.** No real airframe has flown through this yet.
- Objectives are geometric. Zones and points of interest would let an agent be told
  "survey the north field" rather than given coordinates.
- Small models cannot compute destination coordinates — hence the symbolic `move` verb,
  which takes a bearing and a distance and lets `plan()` do the geodesy.
- Touch devices can view the map but not operate it: pan is bound to the middle mouse button
  and the move order to right-click.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Flologix.

The Docker setup downloads ArduPilot SITL and MAVProxy while building the `sitl` image; both
are GPLv3 and are not part of this repository. If you publish a built `scdrone-sitl` image,
the GPL applies to those parts of it.
