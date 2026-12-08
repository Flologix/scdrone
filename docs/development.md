# Development

## Setup

```bash
npm install          # on a machine with CUDA 13: ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install
npm test             # every workspace
npm run typecheck
npm run build        # includes fetching the speech model into apps/web/public/voice
```

Node 22 or newer.

Two ways to run while developing:

```bash
npm start -w @scdrone/desktop     # everything in one process tree, no Docker
./scripts/dev-up.sh               # Postgres + MQTT in Docker, bridge and `next dev` on the host
```

After changing Fleet or runtime code under `next dev`, restart the web process
(`./scripts/stack-restart.sh`) — hot reload does not replace the runtime singleton.

## Simulated aircraft

```bash
docker compose up -d sitl                                  # three SITL copters in Docker
ARDUPILOT=~/Projects/ardupilot-sitl ./scripts/sitl-up.sh 3  # or a local ArduPilot build
./scripts/sitl-restart.sh 3                                 # fresh ones (batteries drain across runs)
```

In Docker, each copter serves MAVLink over TCP on the container's IP at 5762, 5772, 5782 —
connect the desktop stack to those.

## Tests

| Package | What it covers |
|---|---|
| `commands` | planning, formations, the envelope, deconfliction, the voice grammar (incl. real Whisper transcripts) |
| `runtime` | the Fleet (tracking, continuous orders, ownership, the battery watchdog), dispatch, PGlite queries, preflight |
| `link` | the link service over real sockets |
| `web` | map projection, hit testing, command builders |
| `desktop` | the launcher's port check |

**Regression nets** — `formationGeometry.test.ts`, `plan.test.ts`, `envelope.test.ts` were
written against behaviour that flies aircraft. If a change breaks one, the change is wrong.

The habit that found most bugs: **test the property, not the code.** When a comment claims
something, write the check for the claim. When a test fails, diagnose before editing it.

## Acceptance scripts

Real flights against SITL, measured.

| Script | Proves |
|---|---|
| `sitl-smoke.mjs` | five stages, end to end |
| `motion-check.mjs` | every verb lands where `plan()` said, spacing held (12 checks) |
| `mcp-check.mjs` | an MCP client flies the fleet; ownership; pilot takeover (12) |
| `setup-check.mjs` | an MCP agent connects aircraft, renames, preflights; disconnect refused airborne (8, needs the desktop stack) |
| `battery-check.mjs` | the watchdog lands a drained aircraft, moving clear of a parked one first (9) |
| `link-loss-check.mjs` | a cut radio: stale, blind orders refused, recovery |
| `link-check.mjs` | preflight for real aircraft (`--commands` also proves the uplink) |

In Docker: `docker compose exec web node scripts/<script>`.

## The desktop app

```bash
npm run dist -w @scdrone/desktop         # → apps/desktop/build/dist/scdrone-<ver>-x86_64.AppImage
./apps/desktop/scripts/install-linux.sh  # install it for your user
```

`dist` runs `scripts/stage.mjs`, which assembles only what ships — the Next standalone
server (built with your `.env*` files set aside, so nothing local is baked in), the bridge,
the link service, production dependencies — then electron-builder packs it. An `afterPack`
hook copies the web server in, because electron-builder prunes its `node_modules`.

The icon's source is `apps/desktop/assets/icon.svg`.

## Conventions

- Raw SQL via `pg`, no ORM. `db/init.sql` is rebased, not migrated (pre-release).
- `packages/commands` has zero runtime dependencies, permanently.
- Do not modify the bridge's command handlers.
- Comments say *why*; the measured facts behind a rule go in `CLAUDE.md`.
