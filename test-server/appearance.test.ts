import {
  SYSTEM_ACCENTS,
  accentForTheme,
  accentIconFor,
  accentSelectionFor,
  compositeOver,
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

describe("accentForTheme", () => {
  test("uses the design blue for the system blue in each appearance", () => {
    expect(accentForTheme("#007AFF", "dark")).toBe("#0A84FF");
    expect(accentForTheme("#0A84FF", "dark")).toBe("#0A84FF");
    expect(accentForTheme("#0A84FF", "light")).toBe("#007AFF");
    expect(accentForTheme("#007AFF", "light")).toBe("#007AFF");
  });

  test("keeps custom accents unchanged", () => {
    expect(accentForTheme("#AF52DE", "dark")).toBe("#AF52DE");
    expect(accentForTheme("#AF52DE", "light")).toBe("#AF52DE");
  });
});

describe("accentIconFor", () => {
  const lightWorkspace = "#FFFFFF";
  const lightInactiveFill = "#EBEBEB";

  test("keeps the approved blue and clamps other folder icons for both light backgrounds", () => {
    for (const accent of SYSTEM_ACCENTS) {
      const icon = accentIconFor(accent, lightInactiveFill);
      if (accent === "#0A84FF") {
        expect(icon).toBe(accent);
        continue;
      }
      for (const background of [lightWorkspace, lightInactiveFill]) {
        const rendered = compositeOver(icon, background, 0.9);
        expect(contrastRatio(rendered, background)).toBeGreaterThanOrEqual(3);
      }
    }
    expect(accentIconFor("#007AFF", lightInactiveFill)).toBe("#007AFF");
  });
});

describe("accentSelectionFor", () => {
  test("uses the design selection blue for the system blue in each theme", () => {
    expect(accentSelectionFor("#0A84FF", "dark")).toBe("#0058D0");
    expect(accentSelectionFor("#0A84FF", "light")).toBe("#0064E1");
    expect(accentSelectionFor("#007AFF", "dark")).toBe("#0058D0");
    expect(accentSelectionFor("#007AFF", "light")).toBe("#0064E1");
  });

  test("keeps white text at WCAG AA for every macOS accent in both themes", () => {
    for (const accent of SYSTEM_ACCENTS) {
      for (const theme of ["dark", "light"] as const) {
        const selection = accentSelectionFor(accent, theme);
        expect(contrastRatio("#FFFFFF", selection)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("clamps bright non-blue accents with extra headroom", () => {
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
