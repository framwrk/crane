#!/usr/bin/env bash
#
# Fail when ROADMAP.md still lists items under `## Implemented`.
#
# Usage: bash scripts/roadmap-check.sh
#
# Implemented items are merged but unreleased. A release describes them in its
# CHANGELOG.md section, so they must be deleted from the roadmap before the
# release is tagged.

set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
roadmap="$root/ROADMAP.md"
[ -f "$roadmap" ] || { printf 'error: ROADMAP.md not found\n' >&2; exit 1; }

grep -qx '## Implemented' "$roadmap" || { printf 'error: ROADMAP.md has no "## Implemented" section\n' >&2; exit 1; }

items=$(
  awk '
    $0 == "## Implemented" { found = 1; next }
    found && /^## / { exit }
    found && /^[-*] / { print }
  ' "$roadmap"
)

if [ -n "$items" ]; then
  printf 'error: ROADMAP.md still lists implemented items. They ship in this release, so delete them\n' >&2
  printf 'from the roadmap and make sure the CHANGELOG.md section describes them:\n%s\n' "$items" >&2
  exit 1
fi
