import { DEFAULT_PREFERENCES, PREFERENCE_DEFINITIONS } from "../src/shared/prefs/prefs.constants";
import { describe, expect, test } from "bun:test";

const clampGlassStrength = PREFERENCE_DEFINITIONS.glassStrength.coerce;
const clampGlassColor = PREFERENCE_DEFINITIONS.glassColor.coerce;

describe("stored liquid glass preferences", () => {
  test("clamps out-of-range values and rounds numbers", () => {
    expect(clampGlassStrength(-20)).toBe(0);
    expect(clampGlassStrength(150)).toBe(100);
    expect(clampGlassStrength(49.6)).toBe(50);
    expect(clampGlassColor(-1)).toBe(0);
    expect(clampGlassColor(101)).toBe(100);
    expect(clampGlassColor(49.6)).toBe(50);
  });

  test("falls back for non-number and non-finite stored values", () => {
    for (const value of ["50", null, undefined, {}, NaN, Infinity, -Infinity, true]) {
      expect(clampGlassStrength(value)).toBe(DEFAULT_PREFERENCES.glassStrength);
      expect(clampGlassColor(value)).toBe(DEFAULT_PREFERENCES.glassColor);
    }
  });
});
