# Configuration

Most configuration is in the app (**Fleet** → connections, aircraft, safety limits) and is
stored in its database. Environment variables cover how it is launched.

## Ports

| Port | What |
|---|---|
| 3210 | web app, HTTP API, MCP endpoint |
| 1884 | MQTT (bridge ↔ web) |
| 9002 | MQTT over WebSocket (the map's live telemetry) |
| 14550/udp | MAVLink: free for aircraft on the desktop app; the bridge's input in Docker |
| 14560/udp | the bridge's input on the desktop app (internal, localhost) |
| 5433 | Postgres (Docker only) |

They are offset from the usual defaults so scdrone can run beside other ground-station
software.

## Data

| Setup | Database | Location |
|---|---|---|
| Desktop app | PGlite (Postgres in WASM) | `~/.config/scdrone` (Electron's per-user folder) |
| From source (`npm start -w @scdrone/desktop`) | PGlite | `~/.local/share/scdrone` · `~/Library/Application Support/scdrone` · `%APPDATA%\scdrone` |
| Docker | Postgres 16 | the `scdrone-pg` volume |

The schema is `db/init.sql`. Docker also loads `db/seed-sitl.sql` (SITL-1..8); the desktop
app seeds no aircraft — they register themselves.

## Environment variables

### Launching (desktop app / `local.js`)

| Variable | Default | |
|---|---|---|
| `SCDRONE_BIND` | `127.0.0.1` | interface to listen on; `0.0.0.0` exposes it to the network — set a token too |
| `SCDRONE_DATA_DIR` | see above | where the database lives |
| `SCDRONE_MCP_TOKEN` | unset | require `Authorization: Bearer <token>` on `/api/mcp` |
| `SCDRONE_AUTO_REGISTER` | `1` | `0` stops aircraft registering themselves |

### Web app

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | required | `postgres://…`, or `pglite:///abs/dir` / `pglite://memory` |
| `MQTT_URL` | required | e.g. `mqtt://127.0.0.1:1884` |
| `SCDRONE_SCHEMA_SQL` | — | schema for a new PGlite database (the launcher sets it) |
| `SCDRONE_HOME_LAT`, `SCDRONE_HOME_LNG` | required | fallback only — the envelope is read from the database |
| `SCDRONE_GEOFENCE_RADIUS_M` … `SCDRONE_MAX_UNITS_PER_AGENT` | see [Safety](../guide/safety.md#the-envelope) | fallbacks for a database with no site row |
| `MQTT_COMMAND_PREFIX` | `gcs/commands` | |
| `MQTT_TELEMETRY_PREFIX` | `telemetry/drone` | |
| `NEXT_PUBLIC_MQTT_WS_URL` | `ws://<page host>:9002` | baked in at build time; leave unset |

### Bridge

| Variable | Default | |
|---|---|---|
| `MQTT_URL` | — | |
| `MAVLINK_UDP_PORT`, `MAVLINK_UDP_HOST` | 14550, all interfaces | where it listens for MAVLink |
| `MAVLINK_BRIDGE_DB_WRITES` | on | the launcher sets `0` (it belongs to the predecessor project's schema) |

The bridge has many timing variables (`MAVLINK_GOTO_*`, `MAVLINK_TAKEOFF_*`); their defaults
encode months of SITL testing. Leave them.

### Building

| Variable | |
|---|---|
| `SCDRONE_STANDALONE=1` | build Next as a self-contained server (the desktop packaging sets it) |
| `ONNXRUNTIME_NODE_INSTALL_CUDA=skip` | needed for `npm install` on a machine with CUDA 13 |
