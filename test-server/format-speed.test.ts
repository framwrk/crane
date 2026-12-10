import { describe, expect, test } from "bun:test";
import { formatSpeed } from "../src/renderer/src/lib/format.utils";

describe("formatSpeed", () => {
  test("handles zero and invalid values in both units", () => {
    expect(formatSpeed(0)).toBe("0 bps");
    expect(formatSpeed(0, "bits")).toBe("0 bps");
    expect(formatSpeed(0, "bytes")).toBe("0 B/s");
    for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatSpeed(bad)).toBe("--");
      expect(formatSpeed(bad, "bytes")).toBe("--");
    }
  });

  test("formats sub-1000 values without decimals and scales bits by 8", () => {
    expect(formatSpeed(50)).toBe("400 bps");
    expect(formatSpeed(50, "bytes")).toBe("50 B/s");
    expect(formatSpeed(500)).toBe("4 Kbps");
    expect(formatSpeed(500, "bytes")).toBe("500 B/s");
  });

  test("applies the decimal precision ladder and strips trailing zeros across units", () => {
    expect(formatSpeed(12_500)).toBe("100 Kbps");
    expect(formatSpeed(12_500, "bytes")).toBe("13 KB/s");
    expect(formatSpeed(50_000_000)).toBe("400 Mbps");
    expect(formatSpeed(50_000_000, "bytes")).toBe("50 MB/s");
    expect(formatSpeed(1_550_000, "bytes")).toBe("1.6 MB/s");
    expect(formatSpeed(1_550_000, "bits")).toBe("12.4 Mbps");
    expect(formatSpeed(125_000_000)).toBe("1 Gbps");
    expect(formatSpeed(1_250_000_000, "bytes")).toBe("1.25 GB/s");
    expect(formatSpeed(1_250_000_000, "bits")).toBe("10 Gbps");
    expect(formatSpeed(125_000_000_000)).toBe("1 Tbps");
    expect(formatSpeed(1_500_000_000_000, "bytes")).toBe("1.5 TB/s");
    expect(formatSpeed(125_000_000_000_000)).toBe("1 Pbps");
    expect(formatSpeed(1_250_000_000_000_000, "bytes")).toBe("1.25 PB/s");
  });

  test("promotes to the next unit when rounding hits 1000", () => {
    expect(formatSpeed(999.6, "bytes")).toBe("1 KB/s");
    expect(formatSpeed(999_950_000, "bytes")).toBe("1 GB/s");
    expect(formatSpeed(124_993_750, "bits")).toBe("1 Gbps");
  });
});
