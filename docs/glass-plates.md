# Liquid Glass material plates

The Settings › Appearance › Window preview shows the same native material as the
main window. In-page content cannot use native vibrancy, so the preview uses four
captured bitmaps ("plates"): dark/light × `sidebar`/`menu`. Each plate is the full
536 × 156 pt preview card at @2x, with the real material over the bundled backdrop
in the mini-window region. The preview clips the plate to the mini window and keeps
tint, mute, sidebar tint, text and the pane as CSS from the same `glassMapping()`
call as the real window.

## Files

- `src/renderer/src/assets/glass-plates/macos-27/dark-sidebar.png`
- `src/renderer/src/assets/glass-plates/macos-27/dark-menu.png`
- `src/renderer/src/assets/glass-plates/macos-27/light-sidebar.png`
- `src/renderer/src/assets/glass-plates/macos-27/light-menu.png`
- `meta.json`: capture date, macOS version, measured material grays and the
  plate-vs-native error. Not bundled by the app.
- `scripts/capture-glass-plates.cjs`: dev-only capture and verification script.

`src/renderer/src/lib/glass-plates.ts` imports the set and
`selectGlassPlateSet()` in `src/shared/appearance/glass-plates.utils.ts` picks the
newest captured macOS major that is not newer than the running macOS. Older macOS
versions fall back to the oldest captured set; newer versions use the newest.
Only the macOS 27 set ships today, so it is also the fallback for 13–26.

## Capture

Run on a Retina Mac with Screen Recording permission for the terminal/host, with
the screen clear around the capture area:

```sh
bun run capture:glass-plates
```

The script opens its own card and vibrancy windows at 100,200 (536 × 156 pt),
captures the four plates with `screencapture`, measures the material gray over a
mid-gray backdrop, and compares the plate in a preview-like card against a live
native capture. It writes `meta.json` and exits non-zero if the tinted error is
outside the ~1/255 acceptance target.

Last capture: macOS 27.2.1, 1072 × 312 px @2x.

| Plate           | Mean error, tinted | Worst pixel | Material gray      |
| --------------- | ------------------ | ----------- | ------------------ |
| dark / sidebar  | 0.52               | 1           | 58 (expected 58)   |
| dark / menu     | 0.46               | 1           | 66 (expected 66)   |
| light / sidebar | 0.31               | 1           | 227 (expected 227) |
| light / menu    | 0.40               | 1           | 213 (expected 213) |

The plate is captured from the native material over the bundled
`preview-backdrop@2x.png`; if the backdrop changes, re-run the capture.

## Release checklist

On each new macOS major (including betas):

1. Run `bun run capture:glass-plates` on that macOS version.
2. Compare `meta.json` with the previous set. If the tinted interior error is
   ≤1/255 and the measured material grays match, keep the previous set.
3. Otherwise add `src/renderer/src/assets/glass-plates/macos-<major>/`, import the
   four plates in `glass-plates.ts`, and add the set to `GLASS_PLATE_SETS`.
4. If the material grays changed, update the `gray` values in
   `src/shared/appearance/glass.utils.ts` and re-run the accent/contrast and
   mapping tests.
5. Commit the new folder and `meta.json` with the release.

Older macOS versions use the oldest captured set until plates are captured on
them; that residual error is unmeasured.
