import type { Preferences } from "@shared/prefs/prefs.types";
import { coercePreferences } from "@shared/prefs/prefs.utils";
import { getDb } from "./database";

export function getPreferences(): Preferences {
  const rows = getDb().prepare("SELECT key, value FROM preferences").all() as {
    key: string;
    value: string | null;
  }[];
  const stored: Record<string, unknown> = {};
  for (const row of rows) {
    if (row.value === null) continue;
    try {
      stored[row.key] = JSON.parse(row.value);
    } catch {
      // Drop the corrupt row rather than losing every other preference.
    }
  }
  return coercePreferences(stored);
}

/** Merges a patch over the current values; returns the full new set. */
export function setPreferences(patch: Partial<Preferences>): Preferences {
  const next = coercePreferences({ ...getPreferences(), ...patch });
  const db = getDb();
  const upsert = db.prepare(
    `INSERT INTO preferences (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  const tx = db.transaction((prefs: Preferences) => {
    for (const [key, value] of Object.entries(prefs)) upsert.run(key, JSON.stringify(value));
  });
  tx(next);
  return next;
}

/**
 * Raw access for keys outside the typed `Preferences` set (for example,
 * persisted window bounds in `window-state.ts`).
 *
 * These store the string verbatim, where the typed accessors above store JSON.
 * The two happen to coincide for booleans and numbers, but not for strings, so
 * a key belongs to one accessor or the other and never both.
 */
export function setPreferenceRow(key: string, value: string): void {
  getDb()
    .prepare(
      `INSERT INTO preferences (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

/** Reads a raw row written by `setPreferenceRow`; `null` when absent. */
export function getPreferenceRow(key: string): string | null {
  const row = getDb().prepare("SELECT value FROM preferences WHERE key = ?").get(key) as { value: string | null } | undefined;
  return row?.value ?? null;
}
