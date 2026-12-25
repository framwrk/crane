import { DEFAULT_PREFERENCES } from "@shared/prefs/prefs.constants";
import type { Preferences } from "@shared/prefs/prefs.types";
import { useSyncExternalStore } from "react";

type PreferencesListener = (next: Preferences, previous: Preferences) => void;

let current: Preferences = DEFAULT_PREFERENCES;
/** False while `current` holds only the defaults and local changes. */
let loaded = false;
let loading: Promise<Preferences> | null = null;
let followedBridge: Window["crane"] | null = null;
const listeners = new Set<PreferencesListener>();

/** Preferences for imperative reads; the defaults until main's values arrive. */
export function getPreferences(): Preferences {
  return current;
}

/** Live Preferences; the defaults until main's values arrive. */
export function usePreferences(): Preferences {
  return useSyncExternalStore(onPreferencesChange, getPreferences);
}

/** Live Preferences, or null until main's values arrive, so Settings never shows an unread default. */
export function useLoadedPreferences(): Preferences | null {
  return useSyncExternalStore(onPreferencesChange, () => (loaded ? current : null));
}

/** Runs `listener` once per change; returns the unsubscribe function. */
export function onPreferencesChange(listener: PreferencesListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Loads Preferences from main and follows later changes. Callers during a load
 * share it, so each can report the same failure; the defaults stay in use then.
 */
export function loadPreferences(): Promise<Preferences> {
  if (followedBridge !== window.crane) {
    followedBridge = window.crane;
    window.crane.prefs.onChange(applyPreferences);
  }
  loading ??= window.crane.prefs
    .get()
    .then((next) => {
      applyPreferences(next);
      return current;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** Saves a patch in main and adopts the full set it stored. */
export async function savePreferences(patch: Partial<Preferences>): Promise<Preferences> {
  const next = await window.crane.prefs.set(patch);
  applyPreferences(next);
  return next;
}

/** Shows a change right away, ahead of main storing it. */
export function patchPreferences(patch: Partial<Preferences>): void {
  update({ ...current, ...patch }, loaded);
}

/** Adopts the full set from main: a load, a save's result, or prefs:changed. */
export function applyPreferences(next: Preferences): void {
  update(next, true);
}

/** A save arrives twice, as prefs:changed and as its own result; only the first notifies. */
function update(next: Preferences, nextLoaded: boolean): void {
  const previous = current;
  const changed = (Object.keys(next) as (keyof Preferences)[]).some((key) => next[key] !== previous[key]);
  if (!changed && nextLoaded === loaded) return;
  if (changed) current = next;
  loaded = nextLoaded;
  for (const listener of listeners) listener(current, previous);
}
