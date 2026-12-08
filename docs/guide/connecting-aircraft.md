# Connecting aircraft

scdrone talks MAVLink, so it flies anything running ArduPilot (and other MAVLink
autopilots for the basics). You tell it how each aircraft is reached; it does the rest.

## Before you connect

Each aircraft needs a **unique MAVLink system id** — the autopilot parameter
`SYSID_THISMAV`. Two aircraft on the same id look like one aircraft, and commands for
either fly the same machine. Set them 1, 2, 3… in Mission Planner or QGroundControl.

For a real aircraft, also set its own failsafes — see [Safety](safety.md#the-autopilots-own-failsafes).

## Adding a connection

Open the menu (**Esc**) → **Connections**, or **Fleet** → **Connections**. Pick the type,
fill in the fields, click **Connect**.

| Your hardware | Type | Settings |
|---|---|---|
| Flight controller plugged in by USB | Serial | its port (`/dev/ttyACM0`, `COM4`), **115200** |
| SiK telemetry radio (3DR, Holybro, RFD900) | Serial | the radio's port (`/dev/ttyUSB0`, `COM3`), **57600** |
| LoRa / other transparent serial radio | Serial | its port and configured baud |
| MANET / mesh IP radio (Doodle Labs, Silvus, Microhard…) | **Network / MANET radio** preset | listens on UDP 14550 |
| Wi-Fi telemetry bridge that sends UDP (ESP8266/ESP32 bridges) | Listen on UDP | `0.0.0.0`, the port it sends to |
| Wi-Fi bridge that serves TCP | TCP | its IP, usually port 5760 |
| ArduPilot SITL | **SITL** preset, or TCP | `127.0.0.1:5760` (+10 per extra instance) |

Serial ports on your computer are listed in the port box. On Linux your user must be in the
`dialout` group to open them (`sudo usermod -aG dialout $USER`, then log out and in).

An aircraft **registers itself** the first time it is heard — it appears as
"Aircraft *sysid*" in the fleet list and on the map. Rename it under **Fleet**.

You can also connect by string, which is what an [agent](agents.md) does:

```
/dev/ttyUSB0:57600       serial port and baud (COM3:57600 on Windows)
udpin:0.0.0.0:14550      listen for UDP
udp:192.168.1.50:14550   send UDP to an address
tcp:192.168.4.1:5760     TCP client
```

Connections are saved and reopen every time the app starts.

## Reading a connection's state

Each connection shows a coloured dot and a line of status. They tell apart the three
different ways a link can fail:

| You see | Meaning | Usually |
|---|---|---|
| green, `sysid 1, 2` | open, and those aircraft are answering | — |
| red, an error | the connection could not open | wrong port name, permissions, nothing at that address |
| amber, `open, nothing heard` | open, but no data at all | radio not paired, aircraft off, wrong address |
| amber, `bytes arriving, no autopilot heartbeat` | data, but not MAVLink | **wrong baud rate** |
| `no answer from host:port` | a TCP address where nothing responds (after 5 s) | wrong IP, device off |

A connection that drops (a USB radio unplugged) is retried every 2 seconds.

## Several aircraft

- **One radio, several aircraft** (a mesh, or SiK in multipoint mode): one connection. Every
  aircraft on it is heard and commanded by its sysid.
- **One radio per aircraft**: one connection each.

Commands for an aircraft go only to the connection it was last heard on, so on a shared
mesh one aircraft's commands do not take up the others' airtime.

## MANET and mesh radios

To scdrone a mesh is just a network. A typical setup:

- **On each aircraft**, the radio's serial port is wired to the flight controller's telemetry
  port, and the radio's serial-to-IP feature sends MAVLink as UDP to the ground station's IP
  on port 14550. (Or a companion computer runs `mavlink-router` to do the same.)
- **On the ground**, your computer joins the mesh through the ground node, and you add the
  **Network / MANET radio** connection.

Configuring the radios themselves — mesh ID, frequency, encryption keys — happens in the
vendor's own tools, not in scdrone.

Mesh bandwidth is shared. scdrone asks each autopilot for 4 Hz telemetry, which is
comfortable for a handful of aircraft; link-quality display and per-link rate limits are
planned.

## How it works

The desktop app's **link service** does what MAVProxy does in the Docker setup: it opens
each connection, acts as the ground station (a heartbeat every second, and a request to
every autopilot it hears to stream its position), and relays everything to the bridge.
See [Architecture](../architecture.md#the-desktop-process-model).

The **Docker** stack relays through MAVProxy instead, so its Connections panel is not used:
point a real aircraft (or `scripts/live-up.sh`) at UDP 14550 on the Docker host, after
`docker compose stop sitl` — two relays fight over the bridge.
