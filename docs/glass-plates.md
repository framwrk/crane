# Liquid Glass material plates

The Settings › Appearance › Window preview shows the same native material as the
main window. In-page content cannot use native vibrancy, so the preview uses four
captured bitmaps ("plates"): dark/light × `sidebar`/`menu`. Each plate is the
visible 380 × 138 pt material region at @2x (760 × 276 px), cropped from the
native material over the bundled backdrop. The preview clips the plate to the
mini window and keeps tint, mute, sidebar tint, text and the pane as CSS from the
same `glassMapping()` call as the real window. Plates are stored in sRGB.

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
captures the material, crops it to the visible 760 × 276 px region, measures the
material gray over a mid-gray backdrop, and compares the plate in a preview-like
card against a live native capture. It writes all four plates and `meta.json` to a
scratch directory, and promotes them to the detected `macos-<major>` folder only
after every plate passes. It exits non-zero and leaves the existing set untouched
if the tinted error is outside the ~1/255 target.

`screencapture` writes the display profile; on this Mac that is Display P3, so the
source crop is a P3-gamut image, not merely an sRGB image with a P3 tag. The script
checks the embedded source profile and converts real P3 sources to sRGB. If a future
capture is already sRGB with a wrong tag, it keeps the pixel values and re-tags
rather than converting. `meta.json` records both `sourceProfile` and `profile`.

Last capture: macOS 27.2.1, 760 × 276 px @2x, Display P3 source converted to sRGB.

| Plate           | Mean error, untinted | Mean error, tinted | Worst pixel | Material gray      |
| --------------- | -------------------- | ------------------ | ----------- | ------------------ |
| dark / sidebar  | 0.12                 | 0.49               | 1           | 58 (expected 58)   |
| dark / menu     | 0.17                 | 0.44               | 1           | 66 (expected 66)   |
| light / sidebar | 0.26                 | 0.40               | 1           | 227 (expected 227) |
| light / menu    | 0.28                 | 0.53               | 1           | 213 (expected 213) |

The four sRGB plates total about 216 KB (down from the full-card captures).

The plate is captured from the native material over the bundled
`preview-backdrop@2x.png`; if the backdrop changes, re-run the capture.

## Release checklist

On each new macOS major (including betas):

1. Run `bun run capture:glass-plates` on that macOS version.
2. Compare `meta.json` with the previous set. If the tinted interior error is
   ≤1/255 and the measured material grays match, keep the previous set.
3. Otherwise add `src/renderer/src/assets/glass-plates/macos-<major>/`, import the
   four plates in `glass-plates.ts`, and add the set to `GLASS_PLATE_SETS`.
4. If the material grays changed, update the global `gray` values in
   `src/shared/appearance/glass.utils.ts` and re-run the mapping and glass-prefs
   tests. The grays are global per theme/material, not stored per plate set. The
   existing accent contrast tests do not cover glass; check glass text contrast
   separately if the grays moved.
5. Commit the new folder and `meta.json` with the release.

Older macOS versions use the oldest captured set until plates are captured on
them; that residual error is unmeasured.
