#!/usr/bin/env bash
# SITL_COUNT copters spaced 25 m apart at CMAC (the seeded geofence home), all funnelled
# through one MAVProxy to the bridge. Same layout as scripts/sitl-up.sh.
#
# Optionally a mixed fleet: SITL_PLANES fixed-wing aircraft (sysid 11, 12…) and SITL_ROVERS
# ground vehicles (sysid 21, 22…), on a row 60 m north. Each instance also serves MAVLink
# on TCP 5762 + 10·instance (SERIAL1), which is how the desktop app's link service
# reaches them.
set -euo pipefail
COUNT=${SITL_COUNT:-3}
PLANES=${SITL_PLANES:-0}
ROVERS=${SITL_ROVERS:-0}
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
# Planes and rovers: the next instances, 25 m apart on a row 60 m north of the copters.
start() { # binary model sysid instance params label
  local port=$((14551 + $4 * 10))
  local lat lng
  lat=$(python3 -c "print(f'{$HOME_LAT + 60 / 111320:.7f}')")
  lng=$(python3 -c "import math; print(f'{$HOME_LNG + ($4 - $COUNT) * 25 / (111320 * math.cos(math.radians($HOME_LAT))):.7f}')")
  mkdir -p "/run/sitl/$3"
  (cd "/run/sitl/$3" && exec "/sitl/$1" --model "$2" --instance "$4" --sysid "$3" \
    --home "$lat,$lng,$HOME_ALT,$HOME_YAW" --uartA "udpclient:127.0.0.1:$port" \
    --defaults "/sitl/$5" > "/run/sitl/$3.log" 2>&1) &
  MASTERS+=("--master=udpin:0.0.0.0:$port")
  echo "$6 up (sysid $3, instance $4, TCP $((5762 + $4 * 10)))"
}
instance=$COUNT
for i in $(seq 1 "$PLANES"); do start arduplane plane $((10 + i)) $instance plane.parm "plane $i"; instance=$((instance + 1)); done
for i in $(seq 1 "$ROVERS"); do start ardurover rover $((20 + i)) $instance rover.parm "rover $i"; instance=$((instance + 1)); done

sleep 3
# The bridge replies to the source of the last packet it received, so its address must
# resolve now; compose starts the bridge first.
host=${BRIDGE%:*}; until getent hosts "$host" >/dev/null; do sleep 1; done
ip=$(getent hosts "$host" | awk '{print $1}')
echo "relay → udp:$ip:${BRIDGE#*:}"
exec mavproxy.py "${MASTERS[@]}" --out="udp:$ip:${BRIDGE#*:}" --daemon --state-basedir=/tmp/mavproxy
