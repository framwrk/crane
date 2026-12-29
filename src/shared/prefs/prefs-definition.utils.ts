/** Everything one Preference declares; its type is `T`. */
export interface PreferenceDefinition<T> {
  default: T;
  /** The value to use for a stored one, which may be missing, corrupt, or out of range. */
  coerce: (stored: unknown) => T;
}

/** An on/off Preference. */
export function toggle(fallback: boolean): PreferenceDefinition<boolean> {
  return { default: fallback, coerce: (stored) => (typeof stored === "boolean" ? stored : fallback) };
}

/** One of a fixed set of names; anything else falls back. */
export function choice<T extends string>(values: readonly T[], fallback: NoInfer<T>): PreferenceDefinition<T> {
  return { default: fallback, coerce: (stored) => values.find((value) => value === stored) ?? fallback };
}

/** A whole number, rounded and clamped to `min`–`max`; a non-number falls back. */
export function wholeNumber(fallback: number, min: number, max: number): PreferenceDefinition<number> {
  return {
    default: fallback,
    coerce: (stored) => (isFiniteNumber(stored) ? Math.min(max, Math.max(min, Math.round(stored))) : fallback),
  };
}

/** A number clamped to `min`–`max` and rounded to 4 decimals; a non-number falls back. */
export function decimalNumber(fallback: number, min: number, max: number): PreferenceDefinition<number> {
  return {
    default: fallback,
    coerce: (stored) =>
      isFiniteNumber(stored) ? Math.round(Math.min(max, Math.max(min, stored)) * 10_000) / 10_000 : fallback,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
