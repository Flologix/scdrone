# HTTP API

What the map, the scripts and the MCP endpoint use. JSON in and out, on port 3210.
Only `/api/mcp` is token-gated (when `SCDRONE_MCP_TOKEN` is set); keep the others on a
trusted network.

## Orders

### `POST /api/command`

The one way an order reaches an aircraft, issued as the pilot.

```json
{ "command": { "verb": "move", "units": ["<id>"], "bearingDeg": 0, "distanceM": 80 } }
```

or a tool-call shape, parsed into one: `{ "tool": { "name": "move", "args": { … } } }`.

Command shapes (`packages/commands/src/command.ts`):

| verb | fields |
|---|---|
| `goto` | `at: {lat, lng}`, `alt?` |
| `move` | `bearingDeg`, `distanceM`, `alt?` |
| `form_up` | `shape`, `at?` |
| `takeoff` | `alt` |
| `land`, `halt` | — |
| `orbit` | `around: {lat, lng}`, `radius` |
| `follow` | `target` |
| `look_at` | `at: {lat, lng}` |
| `survey` | `zone` (name or id), `alt?` |

Returns `order_id`, `verdict` (`pass`, `violate`, `exceeds-authority`), `dispatched`, and
`violations` or `reasons`.

### `GET /api/command`

Every registered unit with live telemetry: `id`, `name`, `sysid`, `position`, `alt_rel_m`,
`battery_pct`, `armed`, `heading_deg`, `speed_mps`, `velocity_enu`, `mode`, `ekf_ok`,
`gps_fix`, `gps_sats`, `prearm_ok`, `vehicle_class`, `loadout`, `roles`, `order_id`,
`telemetry_age_ms`.

### `GET /api/orders` · `GET /api/orders/:id`

The audit log, newest first (`command`, `issued_by`, `verdict`, `dispatched`, `approval`,
`issued_at`), and one order's live progress: `orderId`, `verdict`, `done`, and per-unit
`unitId`, `state`, `detail`, `distanceM`, `stale`, with recent autopilot `events`, and
`progress` (`done`, `total`, `of: "lanes"`, `skipped?`) for a survey. (MCP's
`get_order` is the same, with names joined in.) Progress is kept in memory for the last
500 orders; the audit log keeps everything.

### `GET /api/approvals` · `POST /api/approvals/:id`

Orders waiting for approval; decide one with `{ "decision": "approve" | "refuse" }`. An
approved order is re-checked — hard limits still refuse it.

### `GET /api/fleet`

Which agents control which units, and held orbits/follows.

## Aircraft

| | |
|---|---|
| `GET /api/units` | registered aircraft with connection state |
| `POST /api/units` | `{ name, sysid, vehicle_class? }` |
| `PATCH /api/units/:id` | `{ name?, sysid?, vehicle_class? }` |
| `DELETE /api/units/:id` | only when it is not connected |

## Zones

`GET /api/zones` — every zone: `id`, `name`, `polygon` (`[{lat, lng}, …]`).
`POST /api/zones` `{name, polygon: [[lat, lng], …]}` — three or more corners; 400 `bad_zone`
with the reason otherwise. `DELETE /api/zones/:id` — a survey already flying keeps its lanes.

## Connections (desktop app)

| | |
|---|---|
| `GET /api/links` | `service` (is the link service running), `links` with live `status`, `ports` |
| `POST /api/links` | `{ uri }` — validated; re-adding an existing one re-enables it |
| `PATCH /api/links/:id` | `{ enabled }` |
| `DELETE /api/links/:id` | |

## Site

| | |
|---|---|
| `GET /api/site` | the envelope |
| `PATCH /api/site` | any of `home_lat`, `home_lng`, `geofence_radius_m` (10–50000), `alt_ceiling_m` (5–500), `alt_floor_m` (0–400), `min_spacing_m` (0–200), `battery_reserve_pct`, `battery_floor_pct` (0–100, floor ≤ reserve), `max_units_per_agent` (1–200) |

## App

`GET /api/app` — `version`, and `mcp: { path, token_required }` (never the token).

## Telemetry

Live telemetry is not polled over HTTP: the bridge publishes it on MQTT, which the map
subscribes to over WebSocket (port 9002). Topics: `telemetry/drone/<sysid>` (position and
state), `…/<sysid>/ack` (autopilot command acknowledgements), `…/<sysid>/status` (autopilot
text messages). Commands go out on `gcs/commands/drone/<sysid>/<verb>`.
