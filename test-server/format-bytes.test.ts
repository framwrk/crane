import { describe, expect, test } from "bun:test";
import { formatBytes } from "../src/renderer/src/lib/format.utils";

describe("formatBytes", () => {
  test("formats Finder-style sizes with whole bytes/KB, 1 decimal MB, 2 decimals GB+, and no trailing zeros", () => {
    expect(formatBytes(0)).toBe("Zero bytes");
    expect(formatBytes(56)).toBe("56 bytes");
    expect(formatBytes(3_000)).toBe("3 KB");
    expect(formatBytes(3_200)).toBe("3 KB");
    expect(formatBytes(96_000)).toBe("96 KB");
    expect(formatBytes(96_400)).toBe("96 KB");
    expect(formatBytes(916_000_000)).toBe("916 MB");
    expect(formatBytes(90_700_000)).toBe("90.7 MB");
    expect(formatBytes(385_700_000)).toBe("385.7 MB");
    expect(formatBytes(4_300_000)).toBe("4.3 MB");
    expect(formatBytes(3_100_000_000)).toBe("3.1 GB");
    expect(formatBytes(18_080_000_000)).toBe("18.08 GB");
    expect(formatBytes(116_650_000_000)).toBe("116.65 GB");
    expect(formatBytes(209_600_000_000)).toBe("209.6 GB");
  });

  test("formats TB and PB with up to 2 decimals and no trailing zeros", () => {
    expect(formatBytes(1_000_000_000_000)).toBe("1 TB");
    expect(formatBytes(2_500_000_000_000)).toBe("2.5 TB");
    expect(formatBytes(123_450_000_000_000)).toBe("123.45 TB");
    expect(formatBytes(1_250_000_000_000_000)).toBe("1.25 PB");
  });

  test("moves to the next unit when rounding reaches 1000", () => {
    expect(formatBytes(999_499)).toBe("999 KB");
    expect(formatBytes(999_500)).toBe("1 MB");
    expect(formatBytes(999_949_999)).toBe("999.9 MB");
    expect(formatBytes(999_950_000)).toBe("1 GB");
    expect(formatBytes(999_994_999_999)).toBe("999.99 GB");
    expect(formatBytes(999_995_000_000)).toBe("1 TB");
  });

  test("handles invalid and negative values", () => {
    expect(formatBytes(-1)).toBe("--");
    expect(formatBytes(Number.NaN)).toBe("--");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("--");
  });
});
