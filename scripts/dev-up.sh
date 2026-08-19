#!/usr/bin/env bash
# Bring up everything scdrone needs, in order. Idempotent.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "▶ docker services"
docker compose up -d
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

echo "▶ commander"
if pgrep -f "packages/commander/src/index.ts" >/dev/null; then
  echo "  already running"
else
  set -a; . ./apps/web/.env.local; set +a
  # tsx, not bare node: the workspace packages import siblings with a .js extension that
  # resolves to .ts, which node's type stripping does not remap.
  nohup ./node_modules/.bin/tsx packages/commander/src/index.ts \
    > /tmp/scdrone-commander.log 2>&1 &
  sleep 3
  echo "  started (log: /tmp/scdrone-commander.log)"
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
echo "ready → http://127.0.0.1:3210/api/command"
echo
echo "SITL — MAVProxy relay is REQUIRED. The bridge never requests telemetry"
echo "streams, so ArduPilot will not send position data without a GCS asking:"
echo
echo "  arducopter --model quad --sysid 1 --uartA udpclient:127.0.0.1:14551 \\"
echo "    --defaults \$ARDUPILOT/Tools/autotest/default_params/copter.parm"
echo "  mavproxy.py --master=udpin:0.0.0.0:14551 --out=udp:127.0.0.1:14550"
echo
echo "or simply:  sim_vehicle.py -v ArduCopter --out=udp:127.0.0.1:14550"
