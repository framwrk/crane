#!/usr/bin/env bash
#
# Check that a packaged app.asar holds the app and none of the project's own files.
#
# Usage: bash scripts/verify-asar.sh path/to/app.asar

set -euo pipefail

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] || die "usage: bash scripts/verify-asar.sh path/to/app.asar"
asar_path="$1"
[ -f "$asar_path" ] || die "missing $asar_path"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
# On Windows the paths come out with backslashes.
asar_list=$(cd "$root" && node node_modules/@electron/asar/bin/asar.js list "$asar_path" | tr -d '\r' | tr '\\' '/')

has() {
  printf '%s\n' "$asar_list" | awk -v p="/$1" '$0 == p || index($0, p "/") == 1 { found = 1 } END { exit !found }'
}

for required in \
  "package.json" \
  "out/main/index.js" \
  "out/preload/index.js" \
  "out/renderer/index.html" \
  "node_modules"; do
  has "$required" || die "missing '/$required' in $asar_path"
done

# Project files must stay out of the archive root. Only the root is checked:
# production dependencies legitimately ship their own scripts/ and src/ folders.
for forbidden in \
  ".agents" \
  "test-server" \
  "scripts" \
  "docs" \
  "src" \
  "docker-compose.yml"; do
  if has "$forbidden"; then
    die "forbidden path '/$forbidden' found in $asar_path"
  fi
done
