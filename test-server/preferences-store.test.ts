import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  applyPreferences,
  getPreferences,
  loadPreferences,
  onPreferencesChange,
  savePreferences,
} from "../src/renderer/src/store/preferences.store";
import { getState, setBackend, setShowHidden, setSort } from "../src/renderer/src/store/pane.store";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import type { Preferences } from "../src/shared/prefs/prefs.types";

const originalWindow = globalThis.window;
let stored: Preferences;
let broadcast: ((prefs: Preferences) => void) | null;
let unsubscribe: (() => void) | null;

/** Main as the renderer sees it: a save broadcasts to every window, then answers. */
beforeEach(() => {
  stored = { ...DEFAULT_PREFERENCES };
  broadcast = null;
  unsubscribe = null;
  globalThis.window = {
    crane: {
      prefs: {
        get: async () => ({ ...stored }),
        set: async (patch: Partial<Preferences>) => {
          stored = { ...stored, ...patch };
          broadcast?.({ ...stored });
          return { ...stored };
        },
        onChange: (cb: (prefs: Preferences) => void) => {
          broadcast = cb;
          return () => {};
        },
      },
    },
  } as unknown as Window & typeof globalThis;
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "none" });
  applyPreferences({ ...DEFAULT_PREFERENCES });
});

afterEach(() => {
  unsubscribe?.();
  applyPreferences({ ...DEFAULT_PREFERENCES });
  globalThis.window = originalWindow;
});

function recordChanges(): Preferences[] {
  const seen: Preferences[] = [];
  unsubscribe = onPreferencesChange((next) => seen.push(next));
  return seen;
}

test("a load adopts main's values and follows prefs:changed", async () => {
  stored.rowDensity = "comfortable";
  await loadPreferences();
  expect(getPreferences().rowDensity).toBe("comfortable");

  broadcast?.({ ...stored, transferPanelSide: "left" });
  expect(getPreferences().transferPanelSide).toBe("left");
});

test("one save reaches a reader once, though main broadcasts and answers it", async () => {
  await loadPreferences();
  const seen = recordChanges();

  const saved = await savePreferences({ speedUnit: "bytes" });

  expect(saved.speedUnit).toBe("bytes");
  expect(seen).toHaveLength(1);
  expect(seen[0].speedUnit).toBe("bytes");
  expect(getPreferences()).toBe(seen[0]);
});

test("Show Hidden applies before main answers and is not repeated after", async () => {
  await loadPreferences();
  const seen = recordChanges();

  setShowHidden(true);
  expect(getPreferences().showHidden).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(stored.showHidden).toBe(true);
  expect(seen).toHaveLength(1);
});

test("a new default sort re-sorts both Panes; other changes leave a Pane's own sort alone", async () => {
  await loadPreferences();
  await savePreferences({ defaultSortKey: "size", defaultSortDir: "desc" });
  for (const id of ["left", "right"] as const) {
    expect(getState().panes[id].sortKey).toBe("size");
    expect(getState().panes[id].sortDir).toBe("desc");
  }

  setSort("left", "name");
  await savePreferences({ rowDensity: "comfortable" });
  expect(getState().panes.left.sortKey).toBe("name");
  expect(getState().panes.right.sortKey).toBe("size");
});
