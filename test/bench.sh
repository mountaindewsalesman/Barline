#!/bin/bash
# usage: ASSETS=dir test/bench.sh name1 name2 ...   (expects name.musicxml, name.flac|wav, name.truth.json)
export NODE_PATH=$(npm root -g)
for n in "$@"; do
  a=$n.flac; [ -f "$ASSETS/$a" ] || a=$n.wav
  echo "== $n"; node "$(dirname "$0")/run.js" align "$n.musicxml" "$a" "$n.truth.json" 2>&1 | grep -v "^\[page\]" 
done
