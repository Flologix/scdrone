#!/usr/bin/env bash
# Bring up everything scdrone needs, in order. Idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."
# The banner (docs/art/): 24-bit colour where the terminal has it, plain text otherwise.
case "${COLORTERM:-}" in truecolor|24bit) cat docs/art/banner.ans ;; *) cat docs/art/banner.txt ;; esac; echo

echo "▶ docker services"
docker compose up -d postgres mosquitto   # the rest of compose is the all-in-Docker setup
until docker compose exec -T postgres pg_isready -U scdrone >/dev/null 2>&1; do
  sleep 1
done
echo "  postgres ready"

echo "▶ bridge"
if pgrep -f "packages/bridge/src/bridge.js" >/dev/null; then
  echo "  already running"
else
  MQTT_URL=${MQTT_URL:-mqtt://127.0.0.1:1884} \
  MAVLINK_UDP_PORT=${MAVLINK_UDP_PORT:-14550} \
    nohup node packages/bridge/src/bridge.js > /tmp/scdrone-bridge.log 2>&1 &
  sleep 2
  echo "  started (log: /tmp/scdrone-bridge.log)"
fi

echo "▶ web"
if pgrep -f "next dev -p 3210" >/dev/null; then
  echo "  already running"
else
  (cd apps/web && nohup npm run dev > /tmp/scdrone-web.log 2>&1 &)
  sleep 12
  echo "  started (log: /tmp/scdrone-web.log)"
fi

echo
echo "ready → http://127.0.0.1:3210"
echo
echo "next:  ./scripts/sitl-up.sh 3            # simulated aircraft + the MAVProxy relay"
echo "       node scripts/motion-check.mjs      # every verb, measured against the plan"
echo "       claude mcp add --transport http scdrone http://127.0.0.1:3210/api/mcp"
