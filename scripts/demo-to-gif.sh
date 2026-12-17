#!/usr/bin/env sh
# Frames from scripts/record-demo.mjs -> docs/demo.gif
# (960 px wide, 10 fps, one shared palette).
set -e
list=${1:-docs/.frames/frames.txt}
out=${2:-docs/demo.gif}
filters="fps=10,scale=960:-1:flags=lanczos"
ffmpeg -y -loglevel error -f concat -safe 0 -i "$list" -vf "$filters,palettegen=stats_mode=diff" /tmp/demo-palette.png
ffmpeg -y -loglevel error -f concat -safe 0 -i "$list" -i /tmp/demo-palette.png \
  -lavfi "$filters [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle" "$out"
ls -l "$out"
