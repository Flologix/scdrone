# Getting started

There are three ways to run scdrone. They are the same application underneath.

| | Needs | Best for |
|---|---|---|
| **Desktop app** | nothing (Linux x86_64) | operators — download, launch, connect a drone |
| **From source** | Node 22+ | development, other platforms |
| **Docker** | Docker | trying it with three simulated copters in one command |

All three use the same ports (web 3210, MQTT 1884, MQTT WebSocket 9002), so run one at a
time. The desktop app refuses to start, and says why, if something already holds them.

## Desktop app

Build it once (see [Development](../development.md#the-desktop-app)), then install it for
your user:

```bash
npm run dist -w @scdrone/desktop
./apps/desktop/scripts/install-linux.sh        # --remove to uninstall (keeps your data)
```

Launch **scdrone** from your app launcher. The window opens on the map. Your data lives in
`~/.config/scdrone`.

The app bundles everything it needs — its own Node, an embedded database (PGlite), an MQTT
broker, and the speech model — so it runs with no internet and nothing else installed.

macOS and Windows builds are configured but not yet built or tested.

## From source

```bash
git clone https://github.com/Flologix/scdrone.git && cd scdrone
npm install && npm run build -w @scdrone/web
npm start -w @scdrone/desktop          # → http://127.0.0.1:3210
```

Same as the desktop app, in your browser instead of a window.

## Docker, with simulated copters

```bash
docker compose up -d --wait            # first run builds the images (a few minutes)
```

Open <http://localhost:3210>. Three ArduPilot SITL copters (`SITL-1`..`SITL-3`) are already
connected. `--wait` returns once they can arm, about 50 s from a cold start.
`docker compose down` stops it; add `-v` to also wipe the database.

## Your first flight

With aircraft on the map (Docker's SITL copters, or your own — see
[Connecting aircraft](connecting-aircraft.md)):

1. **Drag a box** around the aircraft to select them.
2. Click **Take off** in the bottom-right bar. They arm and climb to the altitude in the box
   beside it (30 m unless you change it).
3. **Right-click** anywhere on the map. A ghost shows where each will go; they fly there.
4. Pick a **formation** in the bar at the bottom centre — they rearrange.
5. Click **Land**.

Or hold **V** and say *"all units, take off to twenty metres"*, then *"confirm"* — see
[Spoken orders](voice.md).

Press **Esc** for the menu: connections, agents, controls, and Exit.

## Proving it works

The acceptance scripts fly the simulated fleet and measure the result:

```bash
docker compose exec web node scripts/motion-check.mjs   # every verb, measured — 12/12
docker compose exec web node scripts/mcp-check.mjs      # an MCP agent flies the fleet — 12/12
```

More in [Development](../development.md#acceptance-scripts).
