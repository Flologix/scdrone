#!/usr/bin/env bash
# Tiles still frames into one image so a whole trailer can be reviewed at a
# glance (one image to look at instead of eight).
#
#   contact-sheet.sh <out.png> <columns> <still1.png> <still2.png> ...
#
# Each still is scaled to half size. Needs ffmpeg.
set -euo pipefail
out=$1; cols=$2; shift 2
# Stills are named still-<w>x<h>-<t>.png; a shell glob sorts 13 before 2.5,
# so order them by time.
# (No mapfile: macOS still ships bash 3.2.)
IFS=$'\n' files=($(printf '%s\n' "$@" | sort -V)); unset IFS
set -- "${files[@]}"
n=$#
[ "$n" -ge 1 ] || { echo "usage: contact-sheet.sh <out.png> <columns> <stills...>" >&2; exit 2; }
if [ "$n" -eq 1 ]; then
  ffmpeg -loglevel error -y -i "$1" -vf scale=iw/2:ih/2 "$out"
  exit 0
fi
rows=$(( (n + cols - 1) / cols ))
inputs=(); filter=""; labels=""
i=0
for f in "$@"; do
  inputs+=(-i "$f")
  filter+="[$i]scale=iw/2:ih/2[s$i];"
  labels+="[s$i]"
  i=$((i + 1))
done
# xstack needs a full grid; pad the last row with blank tiles.
while [ "$i" -lt $((rows * cols)) ]; do
  filter+="[0]scale=iw/2:ih/2,drawbox=c=white:t=fill[s$i];"
  labels+="[s$i]"
  i=$((i + 1))
done
ffmpeg -loglevel error -y "${inputs[@]}" -filter_complex "${filter}${labels}xstack=inputs=$((rows * cols)):grid=${cols}x${rows}" "$out"
echo "$out"
