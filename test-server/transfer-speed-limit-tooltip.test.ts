import { describe, expect, test } from "bun:test";
import { speedLimitTooltip } from "../src/renderer/src/lib/transfer-speed-limit.utils";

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
});
