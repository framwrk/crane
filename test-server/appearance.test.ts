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
  test("uses the design selection blue for the system blue in each theme", () => {
    expect(accentSelectionFor("#0A84FF", "dark")).toBe("#0058D0");
    expect(accentSelectionFor("#0A84FF", "light")).toBe("#0064E1");
    expect(accentSelectionFor("#007AFF", "dark")).toBe("#0058D0");
    expect(accentSelectionFor("#007AFF", "light")).toBe("#0064E1");
  });

  test("keeps white text readable for every other macOS accent", () => {
    for (const accent of SYSTEM_ACCENTS.filter((value) => value !== "#0A84FF")) {
      for (const theme of ["dark", "light"] as const) {
        const selection = accentSelectionFor(accent, theme);
        expect(contrastRatio("#FFFFFF", selection)).toBeGreaterThanOrEqual(6);
      }
    }
  });

  test("clamps bright accents until white text passes", () => {
    for (const accent of ["#FF9500", "#FFCC00"]) {
      for (const theme of ["dark", "light"] as const) {
        const selection = accentSelectionFor(accent, theme);
        expect(relativeLuminance(selection)).toBeLessThan(relativeLuminance(accent));
        expect(contrastRatio("#FFFFFF", selection)).toBeGreaterThanOrEqual(6);
      }
    }
  });

  test("falls back to system blue for invalid input", () => {
    expect(accentSelectionFor("not-a-colour", "dark")).toBe(accentSelectionFor("#0A84FF", "dark"));
    expect(accentSelectionFor("not-a-colour", "light")).toBe(accentSelectionFor("#0A84FF", "light"));
  });
});
