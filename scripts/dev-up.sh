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

echo "▶ vLLM (agent model)"
if pgrep -f "vllm serve" >/dev/null; then
  echo "  already running"
elif [ ! -x .venv-vllm/bin/vllm ]; then
  echo "  skipped — no .venv-vllm; agents will not be able to think."
  echo "  see scripts/vllm-up.sh to set it up."
else
  nohup ./scripts/vllm-up.sh > /tmp/scdrone-vllm.log 2>&1 &
  echo "  starting (log: /tmp/scdrone-vllm.log) — first run downloads ~5 GB"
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
echo "next:  ./scripts/sitl-up.sh     # simulated aircraft + the MAVProxy relay"
echo "       node scripts/commander-smoke.mjs   # six-stage acceptance test"
