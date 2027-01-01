# Linux packaging

The release workflow, version rules, and changelog steps are in [macOS packaging](macos-packaging.md#release-workflow).
This page covers what differs on Linux.

## Build

Building the native modules needs `g++`, `make`, and Python. After the
[source setup](../README.md#building-from-source):

```bash
bun run rebuild
bun run build:linux
```

This writes `dist/crane-VERSION.AppImage`, `dist/crane-VERSION.deb`, and the unpacked app in
`dist/linux-unpacked`. The updater looks for those exact names, so `linux.artifactName` must not
change. Both packages are x64 only and unsigned.

A native module can need the C library of the system that compiled it, so a package built on a new
distribution may not start on an older one. Releases are built on Ubuntu 24.04 and have to run on
Ubuntu 22.04, which has glibc 2.35. `scripts/verify-linux-release.sh` refuses anything that needs more.

## Packages

The `.deb` installs Crane in `/opt/Crane`, with a menu entry and a `crane` command. Its
`resources/package-type` file tells the updater to download a `.deb`. Every `.deb` has to name a
contact, which is `linux.maintainer` in `electron-builder.yml`.

The AppImage uses electron-builder's newer AppImage tools (`toolsets.appimage`). The default ones need
libfuse2, which Ubuntu no longer installs.

Ubuntu 24.04 and later block unprivileged user namespaces, which Chromium's sandbox needs. The `.deb`
installs an AppArmor profile that allows them for Crane. An AppImage can't, so there it starts with
`--no-sandbox`.

`desktopName` in `package.json` sets the name that Crane's windows carry. It has to match the menu
entry, `crane.desktop`, or the desktop shows the window without Crane's icon.

Crane's data stays in `~/.config/Crane`, and removing the package leaves it there.

## Checks

On Debian or Ubuntu, with `binutils`:

```bash
bash scripts/verify-linux-release.sh vX.Y.Z
```

It checks the package's name, version, and type, the native modules and the glibc they need, the
Agent access command and relay, and the contents of `app.asar`, and writes `dist/checksums.txt`. On a
distribution newer than the release runner it can fail on glibc, as described above.

`scripts/smoke-linux.ts` opens Crane with a temporary profile, waits for its file list, and closes it.
Given a `.deb`, it installs Crane first and removes it afterwards, so that runs only in CI. To try a
built copy:

```bash
bun scripts/smoke-linux.ts dist/crane-X.Y.Z.AppImage
```

CI and the release workflow run both on every build, and open both packages.

## Tests

`bun run test:offline` runs on Linux. Tests of copy-on-write copies are skipped when the temporary
folder's disk can't clone files, as ext4 can't. The UI suites run on macOS only.

## Icon

`build/icons` holds 16, 24, 32, 48, 64, 128, 256, and 512 px versions of
`src/renderer/src/assets/crane-icon.png` with the same rounded corners as `build/icon.ico`. Replace
them together. Without that folder only a 1024 px icon ships, a size many desktops don't look for.
