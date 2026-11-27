#!/usr/bin/env bash
# Start N simulated aircraft, each with the MAVProxy relay the bridge needs.
#
#   ./scripts/sitl-up.sh        # one aircraft
#   ./scripts/sitl-up.sh 4      # four, spaced 25 m apart on the field
#
# The relay is NOT optional. The bridge is a pure listener — it never emits a GCS
# heartbeat and never sends REQUEST_DATA_STREAM — and ArduPilot only streams
# GLOBAL_POSITION_INT once some GCS asks. Without MAVProxy in the middle you get
# HEARTBEAT and TIMESYNC and no position, which looks like a broken bridge and is not.
#
# ONE relay with N masters, not N relays. The bridge keeps a single return address — the
# source of the last packet it received (bridge.js, `remote`) — and sends every outbound
# command there. With one relay per vehicle that address thrashes between them, so a
# command addressed to sysid 1 gets delivered to sysid 3's relay, whose vehicle sees a
# target_system that is not its own and ignores it. Telemetry still looks perfect, because
# inbound is demultiplexed by sysid; only commands break, and only for some vehicles.
#
# Funnelling every vehicle through one MAVProxy gives the bridge one stable return address
# and lets MAVLink's own target_system field do the routing, which is what it is for.
set -euo pipefail
cd "$(dirname "$0")/.."

COUNT=${1:-1}
ARDUPILOT=${ARDUPILOT:-$HOME/Projects/ardupilot}
COPTER="$ARDUPILOT/build/sitl/bin/arducopter"
PARAMS="$ARDUPILOT/Tools/autotest/default_params/copter.parm"
BRIDGE_PORT=${MAVLINK_UDP_PORT:-14550}

# CMAC, the ArduPilot default. Matches the seeded geofence home.
HOME_LAT=-35.363262
HOME_LNG=149.165237
HOME_ALT=584
HOME_YAW=353

if [ ! -x "$COPTER" ]; then
  echo "arducopter not found at $COPTER" >&2
  echo "set ARDUPILOT=/path/to/ardupilot, or build SITL there first" >&2
  exit 1
fi

MASTERS=""
for i in $(seq 1 "$COUNT"); do
  sysid=$i
  instance=$((i - 1))
  # SITL adds 10*instance to every port it opens; the serial port we pick must dodge the
  # same way or instance 2 would try to bind instance 1's.
  uart_port=$((14551 + instance * 10))
  dir="/tmp/sitl-run/$sysid"

  # 25 m of easting each, so they start separated rather than stacked inside the
  # envelope's minimum spacing.
  lng=$(python3 -c "import math; print(f'{$HOME_LNG + $instance * 25 / (111320 * math.cos(math.radians($HOME_LAT))):.7f}')")

  if pgrep -f "arducopter .*--sysid $sysid " >/dev/null; then
    echo "▶ SITL $sysid already running"
  else
    echo "▶ SITL $sysid  (instance $instance, uart $uart_port, home $HOME_LAT,$lng)"
    mkdir -p "$dir"
    (cd "$dir" && setsid nohup "$COPTER" \
      --model quad --instance "$instance" --sysid "$sysid" \
      --home "$HOME_LAT,$lng,$HOME_ALT,$HOME_YAW" \
      --uartA "udpclient:127.0.0.1:$uart_port" --defaults "$PARAMS" \
      > "/tmp/scdrone-sitl-$sysid.log" 2>&1 < /dev/null &)
    sleep 3
  fi

  MASTERS="$MASTERS --master=udpin:0.0.0.0:$uart_port"
done

if pgrep -f "mavproxy.py --master=udpin" >/dev/null; then
  echo "▶ relay already running"
else
  echo "▶ relay (one MAVProxy, $COUNT masters → udp:127.0.0.1:$BRIDGE_PORT)"
  # shellcheck disable=SC2086
  setsid nohup mavproxy.py $MASTERS \
    --out="udp:127.0.0.1:$BRIDGE_PORT" --daemon --state-basedir=/tmp/scdrone-mavproxy \
    > /tmp/scdrone-mavproxy.log 2>&1 < /dev/null &
  sleep 4
fi

echo
echo "waiting for all $COUNT to report position…"
for _ in $(seq 1 60); do
  reporting=$(curl -s http://127.0.0.1:3210/api/command 2>/dev/null \
    | python3 -c "import json,sys; print(sum(1 for u in json.load(sys.stdin)['units'] if u['position']))" 2>/dev/null || echo 0)
  if [ "$reporting" -ge "$COUNT" ]; then
    echo "  ✓ $reporting/$COUNT reporting"
    exit 0
  fi
  sleep 3
done
echo "  only $reporting/$COUNT reporting — check /tmp/scdrone-sitl-*.log and /tmp/scdrone-bridge.log"
