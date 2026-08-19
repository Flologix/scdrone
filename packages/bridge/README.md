# @scdrone/bridge

MAVLink ↔ MQTT translator. UDP :14550 ↔ MQTT.

- **Telemetry:** MAVLink → JSON on `telemetry/drone/<sysid>`
- **Commands:** JSON on `gcs/commands/drone/<sysid>/{goto,arm,mode,takeoff}` → MAVLink

Ported near-verbatim from FLAI_GCS_Version. The timing constants and command sequences
are empirically derived from real ArduPilot behaviour and must not be tuned without SITL
evidence. See the file header for the specific behaviours they work around.

## Run

    MQTT_URL=mqtt://127.0.0.1:1884 node src/bridge.js

## Against SITL

    sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550

Note: ArduPilot only streams telemetry (GLOBAL_POSITION_INT, etc.) to a MAVLink channel
once it has seen a GCS heartbeat / stream-rate request on that channel. This bridge is a
passive listener — it never sends its own heartbeat — so point it at a real GCS relay
(MAVProxy via `--out`, as above, or `sim_vehicle.py`) rather than a bare SITL UDP port.
