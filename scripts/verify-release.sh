#!/usr/bin/env bash
#
# Verify the built Crane DMG and app bundle before a release is created.
#
# Usage: bash scripts/verify-release.sh vX.Y.Z [path/to/Crane.app]

set -euo pipefail

usage() {
  printf 'usage: bash scripts/verify-release.sh vX.Y.Z [path/to/Crane.app]\n' >&2
}

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  usage
  exit 1
fi

tag="$1"
app_override="${2:-}"
case "$tag" in
  v*) version="${tag#v}" ;;
  *) die "tag '$tag' must start with v (for example v0.4.2)" ;;
esac
[ -n "$version" ] || die "tag '$tag' has no version"

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

pkg="$root/package.json"
[ -f "$pkg" ] || die "no package.json at $root"
current=$(plutil -extract version raw "$pkg")
[ "$current" = "$version" ] || die "package.json version is $current, expected $version"

dmg="$root/dist/crane-${version}.dmg"
[ -f "$dmg" ] || die "missing $dmg"

printf '==> hdiutil verify %s\n' "$dmg"
if ! hdiutil verify "$dmg"; then
  die "hdiutil could not verify $dmg"
fi

if [ -n "$app_override" ]; then
  app_path="$app_override"
  [ -d "$app_path" ] || die "missing app bundle at $app_path"
else
  app_matches=()
  while IFS= read -r candidate; do
    [ -n "$candidate" ] && app_matches+=("$candidate")
  done < <(find "$root/dist" -maxdepth 2 -type d -name "Crane.app" | sort)

  if [ "${#app_matches[@]}" -eq 0 ]; then
    die "could not find Crane.app under $root/dist"
  elif [ "${#app_matches[@]}" -gt 1 ]; then
    die "multiple Crane.app bundles found under $root/dist (${app_matches[*]}); pass the expected path as the second argument"
  fi
  app_path="${app_matches[0]}"
fi

plist="$app_path/Contents/Info.plist"
[ -f "$plist" ] || die "missing $plist"
plutil -lint "$plist" >/dev/null || die "invalid Info.plist at $plist"

app_version=$(plutil -extract CFBundleShortVersionString raw "$plist")
[ "$app_version" = "$version" ] || die "Crane.app CFBundleShortVersionString is $app_version, expected $version"

for key in \
  NSDocumentsFolderUsageDescription \
  NSDownloadsFolderUsageDescription \
  NSMoviesFolderUsageDescription \
  NSMusicFolderUsageDescription \
  NSPicturesFolderUsageDescription \
  NSLocalNetworkUsageDescription; do
  desc=$(plutil -extract "$key" raw "$plist" 2>/dev/null || true)
  [ -n "$desc" ] || die "missing or empty $key in $plist"
done

for bad_key in 0 length; do
  if plutil -extract "$bad_key" raw "$plist" >/dev/null 2>&1; then
    die "unexpected malformed extendInfo key '$bad_key' in $plist"
  fi
done

asar_path="$app_path/Contents/Resources/app.asar"
[ -f "$asar_path" ] || die "missing $asar_path"

if [ -x "$root/node_modules/.bin/asar" ]; then
  asar_list=$("$root/node_modules/.bin/asar" list "$asar_path")
elif command -v asar >/dev/null 2>&1; then
  asar_list=$(asar list "$asar_path")
else
  die "asar CLI is not available to inspect $asar_path"
fi

# Project files must stay out of the archive root. Only the root is checked:
# production dependencies legitimately ship their own scripts/ and src/ folders.
for forbidden in \
  ".agents" \
  "test-server" \
  "scripts" \
  "docs" \
  "src" \
  "docker-compose.yml"; do
  if printf '%s\n' "$asar_list" | awk -v p="/$forbidden" '$0 == p || index($0, p "/") == 1 { found = 1 } END { exit !found }'; then
    die "forbidden path '/$forbidden' found in $asar_path"
  fi
done

if command -v shasum >/dev/null 2>&1; then
  checksum=$(shasum -a 256 "$dmg" | awk '{print $1}')
elif command -v sha256sum >/dev/null 2>&1; then
  checksum=$(sha256sum "$dmg" | awk '{print $1}')
else
  die "neither shasum nor sha256sum is available"
fi
[ -n "$checksum" ] || die "could not compute the SHA-256 of $dmg"

printf '%s  %s\n' "$checksum" "$(basename "$dmg")" >"$root/dist/checksums.txt"
printf 'checksum: %s  %s\n' "$checksum" "$(basename "$dmg")"
printf 'verified %s (%s)\n' "$tag" "$app_path"
