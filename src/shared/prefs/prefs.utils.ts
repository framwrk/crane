import {
  DEFAULT_PREFERENCES,
  MAX_GLASS_COLOR,
  MAX_GLASS_STRENGTH,
  MAX_SPEED_LIMIT_MBPS,
  MIN_GLASS_COLOR,
  MIN_GLASS_STRENGTH,
  MIN_SPEED_LIMIT_MBPS,
} from "./prefs.constants";
import type { Preferences } from "./prefs.types";

function boundedGlass(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

/** Stored glass values may be missing, corrupt, out of range, or non-numeric. */
export function clampGlassStrength(value: unknown): number {
  return boundedGlass(value, DEFAULT_PREFERENCES.glassStrength, MIN_GLASS_STRENGTH, MAX_GLASS_STRENGTH);
}

export function clampGlassColor(value: unknown): number {
  return boundedGlass(value, DEFAULT_PREFERENCES.glassColor, MIN_GLASS_COLOR, MAX_GLASS_COLOR);
}

/** Decimal MB/s, rounded to 4 decimals so 0.1 Mbps steps (0.0125 MB/s) round-trip cleanly. */
export function clampSpeedLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_PREFERENCES.speedLimitMBps;
  return Math.round(Math.min(MAX_SPEED_LIMIT_MBPS, Math.max(MIN_SPEED_LIMIT_MBPS, value)) * 10_000) / 10_000;
}

/** Shared network budget in bytes/s, or null when the limit is off. */
export function speedLimitBytesPerSecond(prefs: Pick<Preferences, "speedLimitEnabled" | "speedLimitMBps">): number | null {
  return prefs.speedLimitEnabled ? Math.round(prefs.speedLimitMBps * 1_000_000) : null;
}
