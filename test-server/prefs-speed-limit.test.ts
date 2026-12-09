import { DEFAULT_PREFERENCES, MAX_SPEED_LIMIT_MBPS, MIN_SPEED_LIMIT_MBPS } from "../src/shared/prefs/prefs.constants";
import { clampSpeedLimit, speedLimitBytesPerSecond } from "../src/shared/prefs/prefs.utils";
import { describe, expect, test } from "bun:test";
import { syncSpeedLimit } from "../src/main/services/transfer/speed-limit-sync";

describe("speed limit preferences", () => {
  test("defaults to off at 10 MB/s", () => {
    expect(DEFAULT_PREFERENCES.speedLimitEnabled).toBe(false);
    expect(DEFAULT_PREFERENCES.speedLimitMBps).toBe(10);
    expect(speedLimitBytesPerSecond(DEFAULT_PREFERENCES)).toBeNull();
  });

  test("clamps to 0.1-1,000 MB/s and rounds to one decimal", () => {
    expect(clampSpeedLimit(0.05)).toBe(MIN_SPEED_LIMIT_MBPS);
    expect(clampSpeedLimit(5000)).toBe(MAX_SPEED_LIMIT_MBPS);
    expect(clampSpeedLimit(2.345)).toBe(2.3);
    expect(clampSpeedLimit(0.1)).toBe(0.1);
    expect(clampSpeedLimit(0.15)).toBe(0.2);
    expect(clampSpeedLimit(1000)).toBe(1000);
  });

  test("falls back to 10 MB/s for non-number and non-finite values", () => {
    for (const value of ["2", null, undefined, {}, NaN, Infinity, -Infinity, true]) {
      expect(clampSpeedLimit(value)).toBe(DEFAULT_PREFERENCES.speedLimitMBps);
    }
  });

  test("converts decimal MB/s to bytes and ignores the number while off", () => {
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 2 })).toBe(2_000_000);
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 0.5 })).toBe(500_000);
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: false, speedLimitMBps: 2 })).toBeNull();
  });

  test("turning the switch off and on keeps the stored number", () => {
    const on = { ...DEFAULT_PREFERENCES, speedLimitEnabled: true, speedLimitMBps: 2.5 };
    const off = { ...on, speedLimitEnabled: false };
    const backOn = { ...off, speedLimitEnabled: true };
    expect(off.speedLimitMBps).toBe(2.5);
    expect(backOn.speedLimitMBps).toBe(2.5);
    expect(speedLimitBytesPerSecond(backOn)).toBe(2_500_000);
  });
});

test("the preferences handler syncs the limiter only when the speed limit changes", () => {
  const calls: (number | null)[] = [];
  const limiter = { setRate: (rate: number | null) => calls.push(rate) };
  const on = { speedLimitEnabled: true, speedLimitMBps: 2 };

  syncSpeedLimit(on, { ...on, speedLimitMBps: 2.5 }, limiter);
  expect(calls).toEqual([2_500_000]);

  calls.length = 0;
  syncSpeedLimit(on, { ...on, showHidden: true }, limiter);
  expect(calls).toEqual([]);

  calls.length = 0;
  syncSpeedLimit({ ...on, speedLimitEnabled: false }, on, limiter);
  expect(calls).toEqual([2_000_000]);
});
