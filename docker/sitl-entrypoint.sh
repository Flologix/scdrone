#!/usr/bin/env bash
# SITL_COUNT copters spaced 25 m apart at CMAC (the seeded geofence home), all funnelled
# through one MAVProxy to the bridge. Same layout as scripts/sitl-up.sh.
set -euo pipefail
COUNT=${SITL_COUNT:-3}
BRIDGE=${BRIDGE_ADDR:-bridge:14550}
HOME_LAT=-35.363262 HOME_LNG=149.165237 HOME_ALT=584 HOME_YAW=353

mkdir -p /run/sitl && date +%s > /run/sitl/started
MASTERS=()
for i in $(seq 1 "$COUNT"); do
  instance=$((i - 1)); port=$((14551 + instance * 10))
  lng=$(python3 -c "import math; print(f'{$HOME_LNG + $instance * 25 / (111320 * math.cos(math.radians($HOME_LAT))):.7f}')")
  mkdir -p "/run/sitl/$i"
  (cd "/run/sitl/$i" && exec /sitl/arducopter --model quad --instance "$instance" --sysid "$i" \
    --home "$HOME_LAT,$lng,$HOME_ALT,$HOME_YAW" --uartA "udpclient:127.0.0.1:$port" \
    --defaults /sitl/copter.parm > "/run/sitl/$i.log" 2>&1) &
  MASTERS+=("--master=udpin:0.0.0.0:$port")
  echo "SITL-$i up (instance $instance)"
done
sleep 3
# The bridge replies to the source of the last packet it received, so its address must
# resolve now; compose starts the bridge first.
host=${BRIDGE%:*}; until getent hosts "$host" >/dev/null; do sleep 1; done
ip=$(getent hosts "$host" | awk '{print $1}')
echo "relay → udp:$ip:${BRIDGE#*:}"
exec mavproxy.py "${MASTERS[@]}" --out="udp:$ip:${BRIDGE#*:}" --daemon --state-basedir=/tmp/mavproxy
