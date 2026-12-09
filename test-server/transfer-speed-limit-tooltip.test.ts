import { describe, expect, test } from "bun:test";
import { showsHalfSpeedNote, speedLimitStep, speedLimitTooltip } from "../src/renderer/src/lib/transfer-speed-limit.utils";

describe("speed limit tooltip", () => {
  test("names the stored limit without a trailing decimal", () => {
    expect(speedLimitTooltip(2, false)).toBe("Speed limited to 2 MB/s");
    expect(speedLimitTooltip(0.5, false)).toBe("Speed limited to 0.5 MB/s");
    expect(speedLimitTooltip(12.5, false)).toBe("Speed limited to 12.5 MB/s");
    expect(speedLimitTooltip(10, false)).toBe("Speed limited to 10 MB/s");
  });

  test("adds the half-speed note only while a server-to-server job is active", () => {
    expect(speedLimitTooltip(2, true)).toBe("Speed limited to 2 MB/s. Server-to-server copies run at about half this speed.");
    expect(speedLimitTooltip(2, false)).not.toContain("half");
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

describe("speed limit stepper", () => {
  test("steps by 0.1 at 1 MB/s and below, and by 1 above it", () => {
    expect(speedLimitStep(0.5, 1)).toBe(0.1);
    expect(speedLimitStep(0.9, 1)).toBe(0.1);
    expect(speedLimitStep(1, 1)).toBe(1);
    expect(speedLimitStep(2, 1)).toBe(1);
    expect(speedLimitStep(2, -1)).toBe(1);
  });

  test("decreasing from exactly 1 MB/s lands on 0.9, never 0", () => {
    expect(speedLimitStep(1, -1)).toBe(0.1);
    expect(speedLimitStep(0.9, -1)).toBe(0.1);
  });
});
