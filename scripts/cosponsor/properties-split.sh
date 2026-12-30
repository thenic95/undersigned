#!/usr/bin/env bash
# Same seed and cases as properties.mjs, one process per property. On an 8-thread
# Linux laptop the single run did not finish in 15 minutes. This takes about 4.
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
export work source="$PWD/cosponsor" RAYON_NUM_THREADS=1
test -d "$source/build/packages" || (cd "$source" && aiken build)
one() {
  local dir="$work/$1"; mkdir -p "$dir/build"
  cp -R "$source"/{aiken.toml,aiken.lock,lib,validators} "$dir"
  cp -R "$source/build/packages" "$dir/build/"
  (cd "$dir" && aiken check -D --seed 42001 --max-success 500 -e -m "$1" 2>/dev/null) > "$work/$1.json" &&
    grep -q '"iterations": 500' "$work/$1.json" && grep -q '"passed": 1' "$work/$1.json" &&
    echo "pass $1" || { echo "FAIL $1"; return 1; }
}
export -f one
names=$(grep -hoE '^test [a-z0-9_]+' "$source"/lib/*.ak "$source"/validators/*.ak | cut -d' ' -f2)
count=$(wc -l <<< "$names"); test "$count" -ge 29
xargs -P "${JOBS:-4}" -I{} bash -c 'one {}' <<< "$names"
echo "$count properties passed with $((count * 500)) cases"
