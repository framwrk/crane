import {
  DEFAULT_PREFERENCES,
  MAX_GLASS_COLOR,
  MAX_GLASS_STRENGTH,
  MIN_GLASS_COLOR,
  MIN_GLASS_STRENGTH,
} from "./prefs.constants";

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
