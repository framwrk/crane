/**
 * Pick the newest captured native-material plate set that is not newer than
 * the running macOS. The renderer supplies the asset table; this module stays
 * free of image imports so it can be unit-tested with plain Bun.
 */
export function selectGlassPlateSet<T extends { major: number }>(
  systemVersion: string | null | undefined,
  sets: readonly T[],
): T | undefined {
  if (sets.length === 0) return undefined;
  const ordered = [...sets].sort((a, b) => a.major - b.major);
  const major = Number.parseInt(systemVersion ?? "", 10);
  if (!Number.isFinite(major)) return ordered[ordered.length - 1];
  let selected = ordered[0];
  for (const set of ordered) {
    if (set.major <= major) selected = set;
    else break;
  }
  return selected;
}
