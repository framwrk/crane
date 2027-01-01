# macOS packaging

## App identity and existing profiles

The app is **Crane**, the package is `crane`, and the macOS bundle identifier is
`com.framwrk.crane`. Release assets use `crane-VERSION.dmg` and updates come from
`framwrk/crane`. Development explicitly sets the application name to `Crane` too.

Crane uses `~/Library/Application Support/Crane`, with `crane.db`, `keybindings.json`,
and the `secrets/` directory. Logs use `crane.log` under the app's logs directory.
The app does not automatically import or delete profiles from earlier app identities.

To retain an existing profile, quit both applications and back up the earlier profile
before launching Crane. Copy its contents into Crane's profile directory, renaming the
database to `crane.db` (and any matching `-wal`/`-shm` sidecars to the same base name).
Do not overwrite a Crane profile containing newer data. Keep the backup until favorites,
known host keys, preferences, and custom keybindings have been checked in Crane.
Encrypted secrets are tied to Electron's macOS Keychain identity; copying the files
alone does not guarantee they can be decrypted. Re-enter and save connection credentials
in Crane when needed. macOS may also request folder and Local Network permissions again.

Existing releases retain their original filenames. Publish a new version after the rename
so Crane's updater can find the expected DMG and matching checksums. Older installed clients
expect their original DMG name and cannot automatically install the renamed asset; direct
those users to install the first Crane release manually.

## Package contents

`electron-builder.yml` allowlists `out/**` and `package.json`. Electron Builder adds
production dependencies from `node_modules` separately and automatically unpacks native
modules. Source files, tests, scripts, documentation, local agent files, and other project
files must stay outside `app.asar`. Runtime assets imported by Vite belong in `out/`.

`mac.extendInfo` must be a dictionary. Its five `NS*FolderUsageDescription` strings and
`NSLocalNetworkUsageDescription` become top-level keys in `Crane.app/Contents/Info.plist`.
Without `NSLocalNetworkUsageDescription`, macOS never asks for Local Network access and
connections to LAN hosts such as a NAS fail with `EHOSTUNREACH`.

`mac.identity: "-"` ad-hoc signs the whole bundle as `com.framwrk.crane`. Unsigned builds
keep Electron's stock signature, which no longer matches the modified bundle; macOS then
denies Local Network access without prompting. Ad-hoc signing with the hardened runtime
needs `com.apple.security.cs.disable-library-validation` in `build/entitlements.mac.plist`. An array instead produces numeric keys
and a `length` key, which macOS does not use as folder usage descriptions.

Run the configuration regressions before packaging:

```bash
bun test test-server/packaging.test.ts
```

After installing and rebuilding the declared dependencies as described in the README,
build locally without signing or publishing:

```bash
CSC_IDENTITY_AUTO_DISCOVERY=false bun run build:mac
```

Inspect the actual packaged files, not just the YAML:

```bash
plutil -lint dist/mac-arm64/Crane.app/Contents/Info.plist
plutil -p dist/mac-arm64/Crane.app/Contents/Info.plist
node_modules/.bin/asar list dist/mac-arm64/Crane.app/Contents/Resources/app.asar
```

Verify that:

- Documents, Downloads, Movies, Music, and Pictures descriptions and
  `NSLocalNetworkUsageDescription` are top-level strings, with no numeric keys or `length` key.
- `codesign -dv` reports `Identifier=com.framwrk.crane`, and
  `codesign --verify --deep --strict` passes on the app.
- The archive has only `out`, `package.json`, and `node_modules` at its root. Main and
  preload entry points, renderer HTML, JavaScript, CSS, fonts, and other built assets exist.
- Production dependencies remain present, including `better-sqlite3`, `ssh2`, and
  `basic-ftp`. Native binaries have matching files in `app.asar.unpacked`.
- `node-pty` (the local terminal) is a second native dependency: `bun run rebuild` compiles
  `better-sqlite3,node-pty`, and `asarUnpack` covers `node_modules/node-pty/**`. Its
  `spawn-helper` must exist unpacked, be executable, and pass `codesign -v`; node-pty 1.1.0's
  published `prebuilds/**/spawn-helper` ships without its execute bit, so the rebuild's
  `build/Release/spawn-helper` is the copy that works. The package excludes node-pty's
  build-time weight (`prebuilds`, `deps`, `third_party`, `src`), so the published prebuild
  helpers never reach the app and only `lib/` and `build/Release` ship.
- Run `hdiutil verify` on the DMG to check its integrity.

To preserve an existing `dist/mac-arm64` build, pass
`--config.directories.output=dist/packaging-check` to `bun run build:mac` and adjust the
inspection paths. For verification using only the already installed Electron distribution,
also pass `--config.electronDist=node_modules/electron/dist`.

## App icon

The icon source is `build/Icon.icon` (Icon Composer, with Aqua, Dark Aqua and
tintable appearances). In Dark Aqua the background layer is hidden and the
fill is `automatic`, so the icon sits on the same system dark background as
Apple's icons; do not add a custom dark fill or dark background image.
Packaging never runs `actool`, so building the app does not require Xcode:

- `build/Assets.car` is the compiled catalog copied to
  `Crane.app/Contents/Resources/Assets.car`. Recompile it with the manual
  **compile-icon** workflow (Actions → Compile icon → Run workflow) on the
  branch, then take `out-13/Assets.car` from the `compiled-icon-13` artifact. It
  is built with `--minimum-deployment-target 13.0`; rendering on macOS 13–15 is
  not yet verified on those systems, so `build/icon.icns` remains the fallback
  there.
- `build/icon.icns` is the flat fallback for macOS 13–15 and the DMG volume
  icon. Build it from the approved 1024px pre-masked artwork with `iconutil`;
  its iconset covers 16, 32, 128, 256 and 512 at 1x and 2x. `mac.icon` stays
  `build/icon.icns`: pointing it at `build/Icon.icon` makes every build run
  `actool`, which requires Xcode 26.
- `electron-builder.yml` copies `build/Assets.car` through `extraResources`
  and sets `CFBundleIconName` to `Icon`; electron-builder supplies
  `CFBundleIconFile` as `icon.icns`.

Verify a packaged app:

```bash
plutil -p dist/mac-arm64/Crane.app/Contents/Info.plist | grep CFBundleIcon
cmp build/Assets.car dist/mac-arm64/Crane.app/Contents/Resources/Assets.car
assetutil --info dist/mac-arm64/Crane.app/Contents/Resources/Assets.car | grep Icon
codesign --verify --deep --strict dist/mac-arm64/Crane.app
```

The in-app icon is `src/renderer/src/assets/crane-icon.png`, a 512px
full-bleed square of the default appearance; Settings rounds it in CSS.

## Release workflow

- Push a `vMAJOR.MINOR.PATCH` tag only after its commit is on `main` and its version matches `package.json`.
- [Release CI](../.github/workflows/release.yml) runs formatting, lint, typechecks, and offline tests, rebuilds native
  modules, then builds and verifies the unsigned arm64 DMG package. It does not run the UI suite. Two more jobs
  build the Windows installer ([Windows packaging](windows-packaging.md)) and the Linux packages
  ([Linux packaging](linux-packaging.md)). Only when all three pass does a last job publish the release, with every
  file and one `checksums.txt`.
- `bash scripts/verify-release.sh vX.Y.Z` verifies the DMG, locates `Crane.app` under `dist/`, checks the app
  version, `Info.plist` usage descriptions, and `app.asar` contents, and writes `dist/checksums.txt`. Versions below 1.0.0 are marked as GitHub prereleases.
- Before tagging, rename `## [Unreleased]` in [`CHANGELOG.md`](../CHANGELOG.md) to `## [X.Y.Z] - YYYY-MM-DD`, add
  a fresh empty `Unreleased` section above it, and update the compare links at the bottom. Release CI runs
  `bash scripts/changelog-notes.sh X.Y.Z` early and fails if that section is missing or empty; its output becomes the
  GitHub Release notes. Run the script locally to preview them.
- In the same commit, delete everything under `## Implemented` in [`ROADMAP.md`](../ROADMAP.md); those items ship in
  this release and the changelog section now describes them. Release CI runs `bash scripts/roadmap-check.sh` and
  fails while that section still lists items. The renderer also bundles `CHANGELOG.md` for
  Settings → What’s New and the post-update sheet, so the released section is what users see in the app.
- `bash scripts/preview-release-notes.sh X.Y.Z` previews GitHub-generated notes (merged PR titles) with an
  authenticated `gh` CLI, which helps draft the changelog section. It reads remote history and does not publish
  anything.
- On a new macOS major, re-run `bun run capture:glass-plates` and follow
  [`docs/glass-plates.md`](glass-plates.md) before tagging.
