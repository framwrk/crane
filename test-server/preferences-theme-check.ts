/**
 * Drives the renderer's Preference store and theme from launch in its own
 * process: both keep state and listeners for the life of the module, and the
 * theme needs a fake `document` that must not reach other test files.
 */
import type { Preferences } from "../src/shared/prefs/prefs.types";
import assert from "node:assert/strict";
import { isLinux } from "../src/shared/platform/platform.utils";

const classes = new Set<string>();
const attributes = new Set<string>();
let themeApplies = 0;
const root = {
  classList: {
    toggle: (name: string, on: boolean) => {
      if (name === "dark") themeApplies++;
      if (on) classes.add(name);
      else classes.delete(name);
    },
    contains: (name: string) => classes.has(name),
  },
  dataset: {} as Record<string, string>,
  hasAttribute: (name: string) => attributes.has(name),
  toggleAttribute: (name: string, on: boolean) => {
    if (on) attributes.add(name);
    else attributes.delete(name);
  },
  style: { setProperty: () => {} },
};

let getImpl: () => Promise<Preferences> = async () => {
  throw new Error("prefs IPC failed");
};
let gets = 0;
const subscribers: ((prefs: Preferences) => void)[] = [];

const fakeWindow = {
  // The system is dark; reduced transparency is off.
  matchMedia: (query: string) => ({ matches: query.includes("dark"), addEventListener: () => {} }),
  crane: {
    prefs: {
      get: () => {
        gets++;
        return getImpl();
      },
      onChange: (cb: (prefs: Preferences) => void) => {
        subscribers.push(cb);
        return () => {};
      },
    },
    appearance: { accentColor: async () => "#0A84FF", onAccentColorChange: () => () => {} },
    window: { isFocused: async () => true, onFocusChange: () => () => {} },
  },
};
Object.assign(globalThis, { window: fakeWindow, document: { documentElement: root } });

const { DEFAULT_PREFERENCES } = await import("../src/shared/prefs/prefs.constants");
const store = await import("../src/renderer/src/store/preferences.store");
const { initTheme } = await import("../src/renderer/src/lib/theme.utils");

// The first paint follows the system, before main has answered.
initTheme();
assert.equal(classes.has("dark"), true);
assert.equal(root.dataset.glass, isLinux ? "off" : "on");
assert.equal(themeApplies, 1);

// Callers during a load share it, and each sees its failure.
const results = await Promise.allSettled([store.loadPreferences(), store.loadPreferences()]);
assert.deepEqual(
  results.map((result) => result.status),
  ["rejected", "rejected"],
);
assert.equal(gets, 1);
assert.deepEqual(store.getPreferences(), DEFAULT_PREFERENCES);
assert.equal(themeApplies, 1);

// A later load asks main again without following it twice.
getImpl = async () => ({ ...DEFAULT_PREFERENCES, appearance: "light" });
await store.loadPreferences();
assert.equal(gets, 2);
assert.equal(subscribers.length, 1);
assert.equal(classes.has("dark"), false);
assert.equal(themeApplies, 2);

// One prefs:changed event reaches the theme once; a repeat does nothing.
const next: Preferences = { ...DEFAULT_PREFERENCES, appearance: "dark", glassEnabled: false };
subscribers[0](next);
subscribers[0]({ ...next });
assert.equal(classes.has("dark"), true);
assert.equal(root.dataset.glass, "off");
assert.equal(themeApplies, 3);
