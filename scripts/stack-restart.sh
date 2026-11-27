#!/usr/bin/env bash
# Restart the bridge and the web app — the two processes that load changed code. Leaves
# docker and SITL alone.
#
# Kills by whoever owns the port, and that owner's whole process group. Not by name: a
# pattern that matches the process also matches any shell whose command line mentions it.
# Not by a saved PID either: `setsid` forks when it has to, so `$!` names a process that
# is already gone while the server lives on — and a dev server that survives a restart
# keeps serving its old in-memory state behind freshly hot-reloaded code.
set -euo pipefail
cd "$(dirname "$0")/.."
WEB_PORT=${WEB_PORT:-3210}
BRIDGE_PORT=${MAVLINK_UDP_PORT:-14550}

kill_port() { # proto port
  local pids
  pids=$(ss -H -lnp "( sport = :$2 )" -A "$1" 2>/dev/null | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)
  for pid in $pids; do
    local pgid; pgid=$(ps -o pgid= -p "$pid" | tr -d ' ')
    [ -n "$pgid" ] && kill -- "-$pgid" 2>/dev/null || kill "$pid" 2>/dev/null || true
  done
  for _ in $(seq 1 20); do
    ss -H -lnp "( sport = :$2 )" -A "$1" 2>/dev/null | grep -q pid= || return 0
    sleep 0.5
  done
  echo "port $2/$1 is still held" >&2; return 1
}

kill_port tcp "$WEB_PORT"
kill_port udp "$BRIDGE_PORT"

MQTT_URL=${MQTT_URL:-mqtt://127.0.0.1:1884} MAVLINK_UDP_PORT=$BRIDGE_PORT MAVLINK_LOG_COMMAND_ACK=1 \
  setsid node packages/bridge/src/bridge.js > /tmp/scdrone-bridge.log 2>&1 < /dev/null &
(cd apps/web && setsid npm run dev > /tmp/scdrone-web.log 2>&1 < /dev/null &)

for _ in $(seq 1 60); do curl -sf -o /dev/null "http://127.0.0.1:$WEB_PORT/api/fleet" && break; sleep 1; done
started=$(ss -H -ltnp "( sport = :$WEB_PORT )" | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
echo "web on :$WEB_PORT (pid $started, started $(ps -o lstart= -p "$started"))"
