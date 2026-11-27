#!/usr/bin/env bash
# Restart every SITL aircraft and the relay — fresh batteries, fresh state. Leaves the
# bridge and the web app running; they reconnect on their own.
#
#   ./scripts/sitl-restart.sh 3
set -euo pipefail
cd "$(dirname "$0")/.."
# Patterns in brackets so they never match this script's own command line.
pkill -f '[a]rducopter --model' || true
pkill -f '[m]avproxy.py --master=udpin' || true
sleep 2
exec ./scripts/sitl-up.sh "${1:-3}"
