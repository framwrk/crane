import {
  SETTINGS_ACCENT_SURFACES,
  SYSTEM_ACCENTS,
  accentForTheme,
  accentTextFor,
  contrastRatio,
} from "../src/shared/appearance/appearance.utils";
import { describe, expect, test } from "bun:test";

describe("settings accent text", () => {
  for (const theme of ["light", "dark"] as const) {
    test(`${theme}: every accent stays readable on settings surfaces`, () => {
      const surfaces = SETTINGS_ACCENT_SURFACES[theme];
      for (const accent of SYSTEM_ACCENTS) {
        const themed = accentForTheme(accent, theme);
        const text = accentTextFor(themed, surfaces.track, theme);
        expect(contrastRatio(text, surfaces.card)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(text, surfaces.sidebar)).toBeGreaterThanOrEqual(4.5);
        // The progress fill sits on the track; the same value must clear 3:1.
        expect(contrastRatio(text, surfaces.track)).toBeGreaterThanOrEqual(3);
      }
    });
  }

  test("the reported purple-dark and blue-light cases are covered", () => {
    const purple = accentForTheme("#AF52DE", "dark");
    const purpleText = accentTextFor(purple, SETTINGS_ACCENT_SURFACES.dark.track, "dark");
    expect(contrastRatio(purpleText, SETTINGS_ACCENT_SURFACES.dark.card)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(purpleText, SETTINGS_ACCENT_SURFACES.dark.track)).toBeGreaterThanOrEqual(3);

    const blue = accentForTheme("#007AFF", "light");
    const blueText = accentTextFor(blue, SETTINGS_ACCENT_SURFACES.light.track, "light");
    expect(contrastRatio(blueText, SETTINGS_ACCENT_SURFACES.light.card)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(blueText, SETTINGS_ACCENT_SURFACES.light.track)).toBeGreaterThanOrEqual(3);
  });
});
