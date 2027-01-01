#!/usr/bin/env bash
#
# Verify the built Windows installer and unpacked app before a release is created.
# Runs on Windows in Git Bash.
#
# Usage: bash scripts/verify-windows-release.sh vX.Y.Z

set -euo pipefail

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] || die "usage: bash scripts/verify-windows-release.sh vX.Y.Z"
tag="$1"
case "$tag" in
  v?*) version="${tag#v}" ;;
  *) die "tag '$tag' must start with v (for example v0.4.2)" ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."

current=$(node -p 'require("./package.json").version')
[ "$current" = "$version" ] || die "package.json version is $current, expected $version"

installer="crane-${version}-setup.exe"
[ -s "dist/$installer" ] || die "missing dist/$installer"

app="dist/win-unpacked"
resources="$app/resources"
modules="$resources/app.asar.unpacked/node_modules"
for file in \
  "$app/Crane.exe" \
  "$resources/crane-mcp.cjs" \
  "$modules/node-pty/build/Release/conpty.node" \
  "$modules/better-sqlite3/prebuilds/win32-x64.node"; do
  [ -s "$file" ] || die "missing $file"
done
cmp -s resources/agent/crane-mcp.cjs "$resources/crane-mcp.cjs" || die "$resources/crane-mcp.cjs is not the current relay"

for file in "$app/Crane.exe" "dist/$installer"; do
  built=$(FILE="$file" powershell.exe -NoProfile -Command '(Get-Item -LiteralPath $env:FILE).VersionInfo.FileVersion' | tr -d '\r')
  [ "$built" = "$version" ] || die "$file has version '$built', expected $version"
done

bash scripts/verify-asar.sh "$resources/app.asar"

(cd dist && sha256sum "$installer" | sed 's/ \*/  /' >checksums.txt)
printf 'checksum: %s\n' "$(cat dist/checksums.txt)"
printf 'verified %s (%s)\n' "$tag" "$installer"
