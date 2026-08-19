#!/usr/bin/env bash
# Start ArduPilot SITL plus the MAVProxy relay the bridge needs.
#
# The relay is NOT optional. The bridge is a pure listener — it never emits a GCS
# heartbeat and never sends REQUEST_DATA_STREAM — and ArduPilot only streams
# GLOBAL_POSITION_INT once some GCS asks. Without MAVProxy in the middle you get
# HEARTBEAT and TIMESYNC and no position, which looks like a broken bridge and is not.
set -euo pipefail
cd "$(dirname "$0")/.."

ARDUPILOT=${ARDUPILOT:-$HOME/Projects/ardupilot}
COPTER="$ARDUPILOT/build/sitl/bin/arducopter"
PARAMS="$ARDUPILOT/Tools/autotest/default_params/copter.parm"

if [ ! -x "$COPTER" ]; then
  echo "arducopter not found at $COPTER" >&2
  echo "set ARDUPILOT=/path/to/ardupilot, or build SITL there first" >&2
  exit 1
fi

mkdir -p /tmp/sitl-run

if pgrep -f "arducopter --model quad" >/dev/null; then
  echo "▶ SITL already running"
else
  echo "▶ SITL"
  (cd /tmp/sitl-run && setsid nohup "$COPTER" --model quad --sysid 1 \
    --uartA udpclient:127.0.0.1:14551 --defaults "$PARAMS" \
    > /tmp/scdrone-sitl.log 2>&1 < /dev/null &)
  sleep 4
  echo "  started (log: /tmp/scdrone-sitl.log)"
fi

if pgrep -f "mavproxy.py --master=udpin" >/dev/null; then
  echo "▶ MAVProxy relay already running"
else
  echo "▶ MAVProxy relay"
  setsid nohup mavproxy.py --master=udpin:0.0.0.0:14551 --out=udp:127.0.0.1:14550 --daemon \
    > /tmp/scdrone-mavproxy.log 2>&1 < /dev/null &
  sleep 3
  echo "  started (log: /tmp/scdrone-mavproxy.log)"
fi

echo
echo "waiting for a GPS fix and telemetry…"
for _ in $(seq 1 40); do
  if curl -s http://127.0.0.1:3210/api/command 2>/dev/null | grep -q '"lat"'; then
    echo "  ✓ telemetry flowing"
    exit 0
  fi
  sleep 3
done
echo "  telemetry not seen yet — check /tmp/scdrone-bridge.log and /tmp/scdrone-sitl.log"
