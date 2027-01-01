# Windows packaging

The release workflow, version rules, and changelog steps are in [macOS packaging](macos-packaging.md#release-workflow).
This page covers what differs on Windows.

## Build

Building the native modules needs Python and the Visual Studio 2022 C++ build tools. After the
[source setup](../README.md#building-from-source):

```powershell
bun run rebuild
bun run build:win
```

This writes `dist/crane-VERSION-setup.exe` and the unpacked app in `dist/win-unpacked`. The updater
looks for that exact installer name, so `nsis.artifactName` must not change.

## Installer

The installer is NSIS, x64 only, and installs for the current user under `%LOCALAPPDATA%\Programs`.
It needs no administrator rights. Crane's data stays in `%APPDATA%\Crane`, and uninstalling leaves it there.

To update, Crane downloads the installer, checks its SHA-256, quits, and then starts it with
`--updated`. The installer replaces the app and opens it again.

The installer and the app are not code-signed, so Windows SmartScreen warns about a downloaded copy.

## Checks

In Git Bash:

```bash
bash scripts/verify-windows-release.sh vX.Y.Z
```

It checks the version of the installer and the app, the native modules, the Agent access relay, and
the contents of `app.asar`, and writes `dist/checksums.txt`.

`scripts/smoke-windows-installer.ps1` installs Crane, opens it, closes it, and uninstalls it. It
changes the computer it runs on, so it installs only in CI. To open and close a built copy with a
temporary profile instead:

```powershell
scripts/smoke-windows-installer.ps1 -App dist\win-unpacked\Crane.exe
```

CI and the release workflow run both on every build.

## Tests

`bun run test:offline` runs on Windows. Tests that need `/bin/sh`, POSIX file modes, or unprivileged
file links are skipped there. Tests that link folders use junctions, which need no extra rights. The
UI suites run on macOS only.

`.gitattributes` keeps LF line endings in a Windows checkout, which Prettier and some tests expect.

## Icon

`build/icon.ico` holds 16, 20, 24, 32, 40, 48, 64, 128, and 256 px versions of
`src/renderer/src/assets/crane-icon.png` with rounded corners. Replace both together, along with the
[Linux icons](linux-packaging.md#icon).
