import {
  SYSTEM_ACCENTS,
  accentSelectionFor,
  contrastRatio,
  normalizeAccent,
  relativeLuminance,
} from "../src/shared/appearance/appearance.utils";
import { describe, expect, test } from "bun:test";

describe("normalizeAccent", () => {
  test("accepts RRGGBB and Electron's RRGGBBAA", () => {
    expect(normalizeAccent("0a84ffff")).toBe("#0A84FF");
    expect(normalizeAccent("#af52de")).toBe("#AF52DE");
  });

  test("rejects malformed values", () => {
    expect(normalizeAccent("blue")).toBeNull();
    expect(normalizeAccent("#12345")).toBeNull();
    expect(normalizeAccent("#GGGGGG")).toBeNull();
  });
});

describe("accentSelectionFor", () => {
  test("keeps white text readable for every macOS accent", () => {
    for (const accent of SYSTEM_ACCENTS) {
      const selection = accentSelectionFor(accent);
      expect(contrastRatio("#FFFFFF", selection)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("clamps bright accents until white text passes", () => {
    for (const accent of ["#0A84FF", "#FF9500", "#FFCC00"]) {
      const selection = accentSelectionFor(accent);
      expect(relativeLuminance(selection)).toBeLessThan(relativeLuminance(accent));
      expect(contrastRatio("#FFFFFF", selection)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("falls back to system blue for invalid input", () => {
    expect(accentSelectionFor("not-a-colour")).toBe(accentSelectionFor("#0A84FF"));
  });
});
