/**
 * Runs the Preference store against a temporary database in its own process:
 * other test files replace the store or the database module, and Bun keeps
 * those mocks for the rest of a `bun test` worker.
 */
import { mkdtempSync, rmSync } from "node:fs";
import type { Preferences } from "../src/shared/prefs/prefs.types";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "bun:test";
import { openTestDatabase } from "./test-database";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "crane-prefs-"));
const { initializeDatabase } = await import("../src/main/services/database-schema");
const db = openTestDatabase(join(dir, "crane.db"));

function writeRow(key: string, value: string | null): void {
  db.prepare("INSERT OR REPLACE INTO preferences (key, value) VALUES (?, ?)").run(key, value);
}

function readRow(key: string): string | null | undefined {
  const row = db.prepare("SELECT value FROM preferences WHERE key = ?").get(key) as { value: string | null } | undefined;
  return row?.value;
}

try {
  initializeDatabase(db);
  mock.module("../src/main/services/database", () => ({ getDb: () => db }));
  const { getPreferenceRow, getPreferences, setPreferenceRow, setPreferences } =
    await import("../src/main/services/prefs-store");
  const { DEFAULT_PREFERENCES } = await import("../src/shared/prefs/prefs.constants");

  assert.deepEqual(getPreferences(), DEFAULT_PREFERENCES);

  // Every Preference round-trips, each stored as JSON under its own key.
  const changed: Preferences = {
    ...DEFAULT_PREFERENCES,
    showHidden: true,
    appearance: "dark",
    defaultConcurrency: 6,
    calculateFolderSizes: true,
    calculateRemoteFolderSizes: true,
    defaultSortKey: "mtime",
    defaultSortDir: "desc",
    foldersFirst: false,
    showFolderIconsInPath: true,
    glassEnabled: false,
    glassStrength: 20,
    glassColor: 70,
    rowDensity: "comfortable",
    previewMaxBytes: 4 * 1024 * 1024,
    defaultKeepaliveSeconds: 0,
    autoReconnect: false,
    transferTimeoutSeconds: 120,
    verifyCopiedFiles: true,
    keepUnfinishedTransfers: false,
    transferMaxRetries: 0,
    speedUnit: "bytes",
    speedStatsWindowSeconds: 120,
    speedLimitEnabled: true,
    speedLimitMBps: 0.1125,
    transferPanelSide: "left",
    editorSaveDebounceMs: 0,
    editorPollIntervalMs: 2000,
    editorUploadTimeoutMs: 90_000,
    automaticallyCheckForUpdates: false,
    receivePrereleaseUpdates: false,
    agentAccessEnabled: true,
    agentAccessLevel: "full",
  };
  for (const [key, value] of Object.entries(changed)) {
    const before = getPreferences();
    assert.deepEqual(setPreferences({ [key]: value } as Partial<Preferences>), { ...before, [key]: value });
    assert.equal(readRow(key), JSON.stringify(value));
  }
  assert.deepEqual(getPreferences(), changed);

  // A patch is validated before it is stored.
  assert.equal(setPreferences({ defaultConcurrency: 99 }).defaultConcurrency, 7);
  assert.equal(readRow("defaultConcurrency"), "7");

  // One bad row costs only its own Preference.
  writeRow("appearance", "{not json");
  writeRow("glassStrength", null);
  writeRow("transferPanelSide", '"top"');
  assert.deepEqual(getPreferences(), {
    ...changed,
    defaultConcurrency: 7,
    appearance: DEFAULT_PREFERENCES.appearance,
    glassStrength: DEFAULT_PREFERENCES.glassStrength,
    transferPanelSide: DEFAULT_PREFERENCES.transferPanelSide,
  });

  // Rows outside the typed set keep their verbatim string and stay out of it.
  assert.equal(getPreferenceRow("windowState"), null);
  setPreferenceRow("windowState", "10,20,800,600");
  setPreferences({ showHidden: false });
  assert.equal(getPreferenceRow("windowState"), "10,20,800,600");
  assert.equal("windowState" in getPreferences(), false);
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
