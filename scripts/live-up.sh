#!/usr/bin/env bash
# Put real aircraft on the bridge, through the same single MAVProxy relay SITL uses.
#
#   ./scripts/live-up.sh /dev/ttyUSB0:57600              # telemetry radio (SiK) or USB
#   ./scripts/live-up.sh /dev/ttyACM0:115200             # flight controller over USB
#   ./scripts/live-up.sh tcp:192.168.4.1:5760            # Wi-Fi bridge that serves TCP
#   ./scripts/live-up.sh udpin:0.0.0.0:14550             # aircraft that sends UDP to us
#   ./scripts/live-up.sh /dev/ttyUSB0:57600 /dev/ttyUSB1:57600   # several, one relay
#
# Why a relay and not the bridge's own serial mode: the bridge is a pure listener — it
# never sends a GCS heartbeat or asks for data streams — and ArduPilot only streams
# position once a GCS asks. MAVProxy asks. It is also exactly the path SITL exercises, so
# everything motion-check.mjs proved carries over unchanged. One relay for every aircraft,
# for the reason sitl-up.sh gives: the bridge keeps one return address.
#
# An aircraft that sends UDP to port 14550 collides with the bridge's default port. Move
# the bridge first:  MAVLINK_UDP_PORT=14560 ./scripts/stack-restart.sh
#                    BRIDGE_PORT=14560 ./scripts/live-up.sh udpin:0.0.0.0:14550
#
# Every aircraft needs a unique MAVLink SYSID_THISMAV and a row at /fleet with that sysid.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ $# -eq 0 ]; then sed -n '2,20p' "$0"; exit 1; fi
BRIDGE_PORT=${BRIDGE_PORT:-${MAVLINK_UDP_PORT:-14550}}

MASTERS=()
for m in "$@"; do
  if [[ "$m" == /dev/* ]]; then
    dev=${m%%:*}; baud=${m##*:}; [ "$baud" = "$m" ] && baud=57600
    [ -e "$dev" ] || { echo "no such device: $dev" >&2; exit 1; }
    [ -r "$dev" ] && [ -w "$dev" ] || { echo "no permission on $dev — add yourself to the uucp/dialout group" >&2; exit 1; }
    MASTERS+=("--master=$dev,$baud")
  else
    MASTERS+=("--master=$m")
  fi
done

if pgrep -f "[m]avproxy.py --master" >/dev/null; then
  echo "a MAVProxy relay is already running (SITL?). Stop it first: pkill -f 'mavproxy.py --master'" >&2
  exit 1
fi

echo "▶ relay: ${MASTERS[*]} → udp:127.0.0.1:$BRIDGE_PORT"
setsid nohup mavproxy.py "${MASTERS[@]}" --out="udp:127.0.0.1:$BRIDGE_PORT" --daemon --state-basedir=/tmp/scdrone-mavproxy-live \
  > /tmp/scdrone-mavproxy-live.log 2>&1 < /dev/null &
sleep 4
echo "  log: /tmp/scdrone-mavproxy-live.log"
echo
echo "next:  node scripts/link-check.mjs              # telemetry-only go/no-go"
echo "       node scripts/link-check.mjs --commands   # also prove the uplink, without motion"
