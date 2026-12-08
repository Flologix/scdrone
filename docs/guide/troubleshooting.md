# Troubleshooting

## The app will not start

**"port 3210 (web) is already in use — is the Docker stack running?"** — the Docker stack, or
another copy, holds the ports. `docker compose stop web bridge mosquitto postgres` (keep
`sitl` for simulated aircraft), or quit the other copy.

**Nothing happens** — run it from a terminal to see why:
`~/Applications/scdrone.AppImage`. The last `[local]` line is the reason.

## An aircraft will not connect

Look at the connection's status line ([what each means](connecting-aircraft.md#reading-a-connections-state)):

| Status | Try |
|---|---|
| `Permission denied` on a serial port | add yourself to `dialout` (Linux), then log out and in |
| `No such file or directory` | the port name changed — check the port list; unplugging can renumber it |
| `open, nothing heard` | is the aircraft powered? radios paired (same NetID/channel)? right IP and port? |
| `bytes arriving, no autopilot heartbeat` | wrong **baud rate** — 57600 for SiK radios, 115200 for USB |
| `no answer from host:port` | wrong IP, or the bridge is off |
| green, but the aircraft is not on the map | it is still registering — wait a second; or two aircraft share a sysid |

## An aircraft will not arm or take off

The order shows **rejected** with the autopilot's own reason — read it in the flight log.

- **"Need Position Estimate"** — no GPS lock yet. A freshly booted SITL takes ~35 s even after
  it reports ready.
- **"Arm: Land mode not armable"** — scdrone switches to GUIDED before arming; if this
  persists, the mode change was refused.
- **Pre-arm failures** — the autopilot's verdict. Fix in Mission Planner / QGroundControl.

Run a preflight first: an agent's `preflight` tool, or `node scripts/link-check.mjs`.

## An order did not happen

Check the result in the status box or flight log:

| Result | Meaning |
|---|---|
| `violate` / refused | a hard limit — the reason names it (`alt_ceiling`, `geofence`, `min_spacing`, `battery_floor`) |
| queued | waiting in Approvals (battery reserve, or an agent over its unit cap) |
| rejected | the autopilot refused, with its reason |
| superseded | a later order took the aircraft |
| timeout | it did not get there in time — the detail says how far short |

**Every order queues for approval** — the batteries are below the reserve. On SITL,
`./scripts/sitl-restart.sh 3` gives fresh ones.

## Voice

| Bar shows | Try |
|---|---|
| **LOADING SPEECH…** for long | the model loads a few seconds after the map; first load is slowest |
| **no microphone** | check the system input device; run from a terminal for the error |
| **too short** | hold V until it says LISTENING, and through the whole phrase |
| stuck on **HEARING…** | it gives up after 30 s and says why; the model may still be loading |
| *"… is not an order I know"* | see [what you can say](voice.md#what-you-can-say) |
| *"group 2 is empty"* | select aircraft and press Ctrl+2 first |

## Simulated aircraft (SITL) disappear after a Docker restart

The SITL container's relay resolves the bridge's address once, at boot. After rebuilding or
recreating the app containers, `docker compose restart sitl`. Their IP also changes —
update TCP connections to them (`docker inspect scdrone-sitl-1 | grep IPAddress`).

## After a Docker restart, nothing works

Postgres and Mosquitto have no restart policy and stay down after Docker restarts:
`docker compose up -d --wait && docker compose restart web bridge`.
