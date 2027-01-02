#!/usr/bin/env bash
#
# Verify the built AppImage, .deb and unpacked app before a release is created.
# Runs on Debian or Ubuntu with binutils.
#
# Usage: bash scripts/verify-linux-release.sh vX.Y.Z

set -euo pipefail

# The C and C++ libraries of Ubuntu 22.04, the oldest system Crane promises to run on.
# Native modules can need the libraries of the system that compiled them, so a build made
# on a newer system than the release workflow's can fail here.
limits="GLIBC_2.35 GLIBCXX_3.4.30"

die() {
  printf 'error: %s\n' "$1" >&2
  exit 1
}

[ "$#" -eq 1 ] || die "usage: bash scripts/verify-linux-release.sh vX.Y.Z"
tag="$1"
case "$tag" in
  v?*) version="${tag#v}" ;;
  *) die "tag '$tag' must start with v (for example v0.4.2)" ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."

current=$(node -p 'require("./package.json").version')
[ "$current" = "$version" ] || die "package.json version is $current, expected $version"

appimage="crane-${version}.AppImage"
deb="crane-${version}.deb"
for file in "$appimage" "$deb"; do
  [ -s "dist/$file" ] || die "missing dist/$file"
done
[ -x "dist/$appimage" ] || die "dist/$appimage is not executable"

app="dist/linux-unpacked"
resources="$app/resources"
modules="$resources/app.asar.unpacked/node_modules"
for file in \
  "$app/crane" \
  "$resources/crane-mcp" \
  "$resources/crane-mcp.cjs" \
  "$modules/node-pty/build/Release/pty.node" \
  "$modules/better-sqlite3/prebuilds/linux-x64.node"; do
  [ -s "$file" ] || die "missing $file"
done
[ -x "$resources/crane-mcp" ] || die "$resources/crane-mcp is not executable"
for file in crane-mcp crane-mcp.cjs; do
  cmp -s "resources/agent/$file" "$resources/$file" || die "$resources/$file is not the current relay"
done

# Packages carry other platforms' prebuilt modules too; only x64 ELF files load here.
while IFS= read -r file; do
  machine=$(readelf --file-header "$file" 2>/dev/null || true)
  case "$machine" in *X86-64*) ;; *) continue ;; esac
  symbols=$(objdump -T "$file")
  for limit in $limits; do
    newest=$(grep -oE "${limit%_*}_[0-9.]+[0-9]" <<<"$symbols"$'\n'"$limit" | sort -Vu | tail -n 1)
    [ "$newest" = "$limit" ] || die "$file needs $newest, newer than $limit"
  done
done < <(printf '%s\n' "$app/crane" && find "$modules" -name '*.node')

field() {
  dpkg-deb --field "dist/$deb" "$1"
}
[ "$(field Package)" = "crane" ] || die "dist/$deb installs '$(field Package)', expected crane"
[ "$(field Version)" = "$version" ] || die "dist/$deb has version '$(field Version)', expected $version"
[ "$(field Architecture)" = "amd64" ] || die "dist/$deb is for '$(field Architecture)', expected amd64"
icon=./usr/share/icons/hicolor/256x256/apps/crane.png
dpkg-deb --fsys-tarfile "dist/$deb" | tar --extract --to-stdout "$icon" >/dev/null || die "dist/$deb has no 256 px icon"
# The updater reads this file to know which package to download.
type=$(dpkg-deb --fsys-tarfile "dist/$deb" | tar --extract --to-stdout ./opt/Crane/resources/package-type)
[ "$type" = "deb" ] || die "dist/$deb has package type '$type', expected deb"

bash scripts/verify-asar.sh "$resources/app.asar"

(cd dist && sha256sum "$appimage" "$deb" >checksums.txt)
printf 'checksums:\n%s\n' "$(cat dist/checksums.txt)"
printf 'verified %s (%s, %s)\n' "$tag" "$appimage" "$deb"
