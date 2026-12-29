import {
  DEFAULT_PREFERENCES,
  MAX_SPEED_LIMIT_MBPS,
  MIN_SPEED_LIMIT_MBPS,
  PREFERENCE_DEFINITIONS,
} from "../src/shared/prefs/prefs.constants";
import { describe, expect, test } from "bun:test";
import { speedLimitBytesPerSecond } from "../src/shared/prefs/prefs.utils";
import { syncSpeedLimit } from "../src/main/services/transfer/speed-limit-sync";

const clampSpeedLimit = PREFERENCE_DEFINITIONS.speedLimitMBps.coerce;

describe("speed limit preferences", () => {
  test("defaults to off at 12.5 MB/s (100 Mbps) in bits", () => {
    expect(DEFAULT_PREFERENCES.speedUnit).toBe("bits");
    expect(DEFAULT_PREFERENCES.speedLimitEnabled).toBe(false);
    expect(DEFAULT_PREFERENCES.speedLimitMBps).toBe(12.5);
    expect(speedLimitBytesPerSecond(DEFAULT_PREFERENCES)).toBeNull();
  });

  test("clamps to 0.1-1,000 MB/s and preserves 4 decimals for exact Mbps round-trips", () => {
    expect(clampSpeedLimit(0.05)).toBe(MIN_SPEED_LIMIT_MBPS);
    expect(clampSpeedLimit(5000)).toBe(MAX_SPEED_LIMIT_MBPS);
    expect(clampSpeedLimit(6.25)).toBe(6.25);
    expect(clampSpeedLimit(0.1125)).toBe(0.1125);
    expect(clampSpeedLimit(2.34567)).toBe(2.3457);
    expect(clampSpeedLimit(0.1)).toBe(0.1);
    expect(clampSpeedLimit(1000)).toBe(1000);
  });

  test("falls back to 12.5 MB/s for non-number and non-finite values", () => {
    for (const value of ["2", null, undefined, {}, NaN, Infinity, -Infinity, true]) {
      expect(clampSpeedLimit(value)).toBe(DEFAULT_PREFERENCES.speedLimitMBps);
    }
  });

  test("converts decimal MB/s to bytes without float noise and ignores the number while off", () => {
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 2 })).toBe(2_000_000);
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 0.5 })).toBe(500_000);
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 6.25 })).toBe(6_250_000);
    expect(speedLimitBytesPerSecond({ speedLimitEnabled: true, speedLimitMBps: 0.1125 })).toBe(112_500);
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
  const unchanged = { ...on, showHidden: true };
  syncSpeedLimit(on, unchanged, limiter);
  expect(calls).toEqual([]);

  calls.length = 0;
  syncSpeedLimit({ ...on, speedLimitEnabled: false }, on, limiter);
  expect(calls).toEqual([2_000_000]);
});
