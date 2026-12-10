import { describe, expect, test } from "bun:test";
import {
  showsHalfSpeedNote,
  speedLimitBounds,
  speedLimitDisplayValue,
  speedLimitFromDisplayValue,
  speedLimitStep,
  speedLimitTooltip,
} from "../src/renderer/src/lib/transfer-speed-limit.utils";

describe("speed limit tooltip", () => {
  test("defaults to bits (Mbps) and formats bytes (MB/s) when requested", () => {
    expect(speedLimitTooltip(12.5, false)).toBe("Speed limited to 100 Mbps");
    expect(speedLimitTooltip(6.25, false, "bits")).toBe("Speed limited to 50 Mbps");
    expect(speedLimitTooltip(0.1125, false, "bits")).toBe("Speed limited to 0.9 Mbps");
    expect(speedLimitTooltip(2, false, "bytes")).toBe("Speed limited to 2 MB/s");
    expect(speedLimitTooltip(0.5, false, "bytes")).toBe("Speed limited to 0.5 MB/s");
    expect(speedLimitTooltip(12.5, false, "bytes")).toBe("Speed limited to 12.5 MB/s");
    expect(speedLimitTooltip(6.25, false, "bytes")).toBe("Speed limited to 6.25 MB/s");
  });

  test("adds the half-speed note only while a server-to-server job is active", () => {
    expect(speedLimitTooltip(12.5, true, "bits")).toBe(
      "Speed limited to 100 Mbps. Server-to-server copies run at about half this speed.",
    );
    expect(speedLimitTooltip(2, true, "bytes")).toBe(
      "Speed limited to 2 MB/s. Server-to-server copies run at about half this speed.",
    );
    expect(speedLimitTooltip(12.5, false, "bits")).not.toContain("half");
  });

  test("adds the half-speed note only for a running server-to-server job", () => {
    expect(showsHalfSpeedNote([{ state: "running", direction: "remote" }])).toBe(true);
    expect(
      showsHalfSpeedNote([
        { state: "queued", direction: "remote" },
        { state: "running", direction: "upload" },
      ]),
    ).toBe(false);
    expect(showsHalfSpeedNote([{ state: "paused", direction: "remote" }])).toBe(false);
  });
});

describe("speed limit unit conversion and bounds", () => {
  test("round-trips Mbps display values through decimal MB/s without snapping", () => {
    const cases: [number, number][] = [
      [100, 12.5],
      [50, 6.25],
      [0.8, 0.1],
      [0.9, 0.1125],
      [8000, 1000],
    ];
    for (const [mbps, mbPerSec] of cases) {
      expect(speedLimitFromDisplayValue(mbps, "bits")).toBe(mbPerSec);
      expect(speedLimitDisplayValue(mbPerSec, "bits")).toBe(mbps);
    }
    expect(speedLimitDisplayValue(6.25, "bytes")).toBe(6.25);
    expect(speedLimitFromDisplayValue(12.5, "bytes")).toBe(12.5);
  });

  test("derives bounds and labels per unit", () => {
    expect(speedLimitBounds("bits")).toEqual({
      min: 0.8,
      max: 8000,
      unitLabel: "Mbps",
      ariaLabel: "Speed limit in Mbps",
    });
    expect(speedLimitBounds("bytes")).toEqual({
      min: 0.1,
      max: 1000,
      unitLabel: "MB/s",
      ariaLabel: "Speed limit in MB per second",
    });
  });
});

describe("speed limit stepper", () => {
  test("steps by 0.1 at 1 and below, and by 1 above it", () => {
    expect(speedLimitStep(0.5, 1)).toBe(0.1);
    expect(speedLimitStep(0.9, 1)).toBe(0.1);
    expect(speedLimitStep(1, 1)).toBe(1);
    expect(speedLimitStep(2, 1)).toBe(1);
    expect(speedLimitStep(2, -1)).toBe(1);
  });

  test("decreasing from exactly 1 lands on 0.9, never 0", () => {
    expect(speedLimitStep(1, -1)).toBe(0.1);
    expect(speedLimitStep(0.9, -1)).toBe(0.1);
  });
});
