import { DEFAULT_PREFERENCES, PREFERENCE_DEFINITIONS } from "../src/shared/prefs/prefs.constants";
import { describe, expect, test } from "bun:test";
import type { Preferences } from "../src/shared/prefs/prefs.types";
import { coercePreferences } from "../src/shared/prefs/prefs.utils";
import { join } from "node:path";

const keys = Object.keys(PREFERENCE_DEFINITIONS) as (keyof Preferences)[];

/** [key, below the minimum, minimum, above the maximum, maximum] */
const RANGES: [keyof Preferences, number, number, number, number][] = [
  ["defaultConcurrency", 0, 1, 8, 7],
  ["glassStrength", -1, 0, 101, 100],
  ["glassColor", -1, 0, 101, 100],
  ["previewMaxBytes", 1, 64 * 1024, 64 * 1024 * 1024, 32 * 1024 * 1024],
  ["defaultKeepaliveSeconds", -1, 0, 301, 300],
  ["transferTimeoutSeconds", 9, 10, 601, 600],
  ["transferMaxRetries", -1, 0, 21, 20],
  ["speedStatsWindowSeconds", 4, 5, 121, 120],
  ["speedLimitMBps", 0, 0.1, 1001, 1000],
  ["editorSaveDebounceMs", -1, 0, 10_001, 10_000],
  ["editorPollIntervalMs", 99, 100, 10_001, 10_000],
  ["editorUploadTimeoutMs", 9_999, 10_000, 300_001, 300_000],
];

const CHOICES: [keyof Preferences, string[]][] = [
  ["appearance", ["system", "light", "dark"]],
  ["defaultSortKey", ["name", "size", "mtime"]],
  ["defaultSortDir", ["asc", "desc"]],
  ["rowDensity", ["compact", "comfortable"]],
  ["speedUnit", ["bits", "bytes"]],
  ["transferPanelSide", ["left", "right"]],
  ["agentAccessLevel", ["readOnly", "ask", "full"]],
];

describe("Preference definitions", () => {
  test("the defaults are the ones Crane shipped with", () => {
    expect(DEFAULT_PREFERENCES).toEqual({
      showHidden: false,
      appearance: "system",
      defaultConcurrency: 4,
      calculateFolderSizes: false,
      calculateRemoteFolderSizes: false,
      defaultSortKey: "name",
      defaultSortDir: "asc",
      foldersFirst: true,
      showFolderIconsInPath: false,
      glassEnabled: true,
      glassStrength: 50,
      glassColor: 0,
      rowDensity: "compact",
      previewMaxBytes: 1024 * 1024,
      defaultKeepaliveSeconds: 15,
      autoReconnect: true,
      transferTimeoutSeconds: 60,
      verifyCopiedFiles: false,
      keepUnfinishedTransfers: true,
      transferMaxRetries: 5,
      speedUnit: "bits",
      speedStatsWindowSeconds: 30,
      speedLimitEnabled: false,
      speedLimitMBps: 12.5,
      transferPanelSide: "right",
      editorSaveDebounceMs: 800,
      editorPollIntervalMs: 1000,
      editorUploadTimeoutMs: 60_000,
      automaticallyCheckForUpdates: true,
      receivePrereleaseUpdates: true,
      agentAccessEnabled: false,
      agentAccessLevel: "readOnly",
    });
  });

  test("missing and wrongly typed values fall back to the default", () => {
    expect(coercePreferences({})).toEqual(DEFAULT_PREFERENCES);
    for (const bad of [undefined, null, {}, [], NaN, Infinity, -Infinity, "nonsense"]) {
      const stored = Object.fromEntries(keys.map((key) => [key, bad]));
      expect(coercePreferences(stored)).toEqual(DEFAULT_PREFERENCES);
    }
  });

  test("a value of another Preference's type falls back too", () => {
    for (const key of keys) {
      const fallback = DEFAULT_PREFERENCES[key];
      for (const bad of [true, 1, "1"]) {
        if (typeof bad === typeof fallback) continue;
        expect(PREFERENCE_DEFINITIONS[key].coerce(bad)).toBe(fallback);
      }
    }
  });

  test("numbers clamp to their range", () => {
    for (const [key, below, min, above, max] of RANGES) {
      const { coerce } = PREFERENCE_DEFINITIONS[key];
      expect(coerce(below)).toBe(min);
      expect(coerce(min)).toBe(min);
      expect(coerce(above)).toBe(max);
      expect(coerce(max)).toBe(max);
    }
  });

  test("numbers round to whole ones, except the speed limit", () => {
    expect(PREFERENCE_DEFINITIONS.defaultConcurrency.coerce(3.6)).toBe(4);
    expect(PREFERENCE_DEFINITIONS.transferTimeoutSeconds.coerce(60.4)).toBe(60);
    expect(PREFERENCE_DEFINITIONS.speedLimitMBps.coerce(2.34567)).toBe(2.3457);
  });

  test("choices accept each of their names and nothing else", () => {
    for (const [key, names] of CHOICES) {
      const { coerce, default: fallback } = PREFERENCE_DEFINITIONS[key];
      for (const name of names) expect(coerce(name)).toBe(name);
      expect(coerce("other")).toBe(fallback);
    }
  });

  test("keys outside the typed set are dropped", () => {
    expect(coercePreferences({ windowBounds: "1,2,3,4" })).toEqual(DEFAULT_PREFERENCES);
  });
});

// Each check mocks modules or adds listeners for the life of its process.
for (const check of ["prefs-store-check.ts", "preferences-theme-check.ts"]) {
  test(`${check} passes in its own process`, () => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, check)], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });
}
