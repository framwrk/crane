#!/usr/bin/env bash
#
# Print the CHANGELOG.md section for a release, ready to use as GitHub Release notes.
#
# Usage: bash scripts/changelog-notes.sh [X.Y.Z]
#
# Defaults to the version in package.json. Fails when CHANGELOG.md has no
# `## [X.Y.Z]` heading or the section is empty. Appends the version's compare
# link when CHANGELOG.md defines one.

set -euo pipefail

usage() {
  printf 'usage: bash scripts/changelog-notes.sh [X.Y.Z]\n' >&2
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

if [ "$#" -gt 1 ]; then
  usage
  exit 1
fi

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
changelog="$root/CHANGELOG.md"
[ -f "$changelog" ] || die "CHANGELOG.md not found"

if [ "$#" -eq 1 ]; then
  version="$1"
else
  version=$(cd "$root" && plutil -extract version raw package.json)
fi

semver_re='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
[[ $version =~ $semver_re ]] || die "version '$version' is not X.Y.Z"

grep -qF "## [$version]" "$changelog" || die "CHANGELOG.md has no '## [$version]' section"

body=$(
  awk -v heading="## [$version]" '
    index($0, heading) == 1 { found = 1; next }
    found && /^## \[/ { exit }
    found && /^\[[^]]+\]: / { exit }
    found { print }
  ' "$changelog" | sed -e '/./,$!d' | sed -e ':a' -e '/^\n*$/{$d;N;ba' -e '}'
)

[ -n "$body" ] || die "the CHANGELOG.md section for $version is empty"

printf '%s\n' "$body"

link=$(grep -F "[$version]: " "$changelog" | head -n 1 | sed -e "s/^\[$version\]: //")
if [ -n "$link" ]; then
  printf '\n**Full Changelog**: %s\n' "$link"
fi
