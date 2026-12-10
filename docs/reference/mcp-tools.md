# MCP tools

Endpoint: `POST /api/mcp`, streamable HTTP. Optional bearer token (`SCDRONE_MCP_TOKEN`).
Orders are issued as `agent:mcp:<client name>`, from the client's MCP handshake.

Units may be named by id or name (`"Aircraft 2"`, `"Falcon-1"`) in every tool.

## Seeing

### `get_fleet`

Every aircraft with live telemetry (heard in the last 10 s): `id`, `name`, `sysid`, `lat`,
`lng`, `alt_rel_m`, `heading_deg`, `speed_mps`, `battery_pct`, `armed`, `mode`, `gps_fix`,
`gps_sats`, `ekf_ok`, `ready_to_arm` (the autopilot's pre-arm verdict), `telemetry_age_ms`,
`loadout`, `roles`, `order_id` (the order that owns it), `controlled_by` (which agent, if
any). Also `zones` (`name`, `center`, `extent_m`, `survey_lanes_at_30m`),
`registered_but_silent`, the site `envelope`, held orbits/follows/surveys, and `you_are`.

### `get_order`

| Argument | |
|---|---|
| `order_id` (required) | from a command tool |
| `wait_s` | wait up to this long (max 50) for it to finish |

Returns `verdict`, `done`, `progress` for a survey (*"4 of 6 lanes"*, *", 1 skipped"*), and per-unit `state` (`sent`, `accepted`, `arrived`, `active`,
`rejected`, `refused`, `queued`, `superseded`, `stopped`, `timeout`), with `detail`,
`distance_to_target_m`, and recent autopilot messages.

## Flying

Every flying tool takes `units` (required, a list) and an optional `wait_s` (max 50 s),
and returns the same shape as `get_order`, plus `refused_because` (hard limits) or
`queued_for_operator` (needs approval) when relevant.

| Tool | Arguments | Does |
|---|---|---|
| `takeoff` | `alt` (m above home) | arm and climb |
| `land` | — | land where they are |
| `halt` | — | stop and hold |
| `goto` | `lat`, `lng`, `alt`? | fly to a point, keeping the arrangement |
| `move` | `bearing_deg`, `distance_m`, `alt`? | travel along a bearing — **use this, not goto, for "80 m north"** |
| `form_up` | `shape`, `lat`?, `lng`? | rearrange into `column`, `sweep`, `v`, `wedge`, `scattered`, `square`, `echelon_left`, `echelon_right`, `stack` |
| `orbit` | `lat`, `lng`, `radius` | circle a point, evenly spaced, facing in |
| `follow` | `target` | keep station on another unit |
| `look_at` | `lat`, `lng` | turn to face a point |
| `survey` | `zone`, `alt`? | fly a named zone in lanes as one shared job until every lane is flown (`done` only then); needs airborne units with a camera, thermal or lidar loadout. See [Roles, zones and surveys](../guide/tasks.md) |

Errors: `bad_arguments` (with what was wrong), `units_held` (another agent is flying them),
`unknown_tool`.

## Setting up

| Tool | Arguments | Does |
|---|---|---|
| `list_connections` | — | every connection with `state`, `aircraft` heard on it (`sysid`, `name`, `heard_ms_ago`), `bytes_in`, a `hint` when bytes arrive without a heartbeat; plus `serial_ports` on this computer |
| `connect` | `uri`, `wait_s`? | open a connection; with `wait_s`, returns once it is open and aircraft answered |
| `disconnect` | `uri`, `pause`? | remove a connection (or pause it). **Refused** (`aircraft_airborne`) while an aircraft on it is flying |
| `add_aircraft` | `name`, `sysid`, `vehicle_class`? | register one before it is talking |
| `rename_aircraft` | `unit`, `name`?, `vehicle_class`? | rename, or set `multicopter` / `rover` / `fixed_wing` |
| `set_loadout` | `unit`, `loadout` | what it carries (`camera`, `thermal`, `lidar`, `gripper`, `winch`, `sprayer`, `relay`); returns the `roles` that gives it |
| `preflight` | `units`? | go/no-go per aircraft: `telemetry`, `gps`, `ekf`, `prearm`, `battery`, `geofence`, each with a reason; `all_go` |

`uri` forms: `/dev/ttyUSB0:57600`, `COM3:57600`, `udpin:0.0.0.0:14550`,
`udp:host:port`, `tcp:host:port`.

Connection tools need the link service (the desktop app). On the Docker stack they return
`no_link_service`.

Setup acts are logged as `[mcp:setup] <agent>: …`. There is no tool to change the safety
envelope, by design.

## A typical session

```
list_connections                          → a serial port /dev/ttyUSB0 is free
connect {uri: "/dev/ttyUSB0:57600", wait_s: 20}
                                          → open, aircraft: Aircraft 1, Aircraft 2
rename_aircraft {unit: "Aircraft 1", name: "Falcon-1"}
preflight                                 → all_go: true
takeoff {units: ["Falcon-1", "Aircraft 2"], alt: 20, wait_s: 45}
                                          → both arrived
move {units: [...], bearing_deg: 0, distance_m: 80, wait_s: 45}
land {units: [...], wait_s: 45}
```
