import { PREFERENCE_DEFINITIONS } from "./prefs.constants";
import type { Preferences } from "./prefs.types";

/** A full set of valid Preferences from stored values that may be missing, corrupt, or out of range. */
export function coercePreferences(stored: Record<string, unknown>): Preferences {
  return Object.fromEntries(
    Object.entries(PREFERENCE_DEFINITIONS).map(([key, definition]) => [key, definition.coerce(stored[key])]),
  ) as Preferences;
}

/** Shared network budget in bytes/s, or null when the limit is off. */
export function speedLimitBytesPerSecond(prefs: Pick<Preferences, "speedLimitEnabled" | "speedLimitMBps">): number | null {
  return prefs.speedLimitEnabled ? Math.round(prefs.speedLimitMBps * 1_000_000) : null;
}
