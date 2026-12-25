import type { DirListing, Entry } from "../src/shared/fs/fs.types";
import { afterEach, expect, test } from "bun:test";
import { copyToOther, trashSelection } from "../src/renderer/src/store/ops.store";
import {
  dismissToast,
  getState,
  navigate,
  selectNames,
  setBackend,
  setShowHidden,
} from "../src/renderer/src/store/pane.store";
import { pruneSelectionToVisible, visibleEntries } from "../src/renderer/src/lib/entry.utils";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import { applyPreferences } from "../src/renderer/src/store/preferences.store";

const originalWindow = globalThis.window;

function entry(name: string, hidden = name.startsWith(".")): Entry {
  return { name, path: `/tmp/test/${name}`, kind: "file", size: 10, mtimeMs: 1000, mode: 0o644, hidden };
}

function installWindow(listings: Record<string, Entry[]>): {
  enqueued: Array<{ names: string[]; destDir: string }>;
  trashed: string[][];
} {
  const enqueued: Array<{ names: string[]; destDir: string }> = [];
  const trashed: string[][] = [];
  globalThis.window = {
    crane: {
      fs: {
        list: async (path: string): Promise<DirListing> => ({
          path,
          entries: listings[path] ?? [],
          availBytes: null,
        }),
        trash: async (paths: string[]) => {
          trashed.push(paths);
        },
      },
      prefs: {
        set: async () => {},
      },
      transfer: {
        enqueue: async (req: { names: string[]; destDir: string }) => {
          enqueued.push({ names: req.names, destDir: req.destDir });
          return "job-1";
        },
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return { enqueued, trashed };
}

afterEach(async () => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES });
  globalThis.window = originalWindow;
});

test("pruneSelectionToVisible removes hidden names from selected, focused, anchor, and renaming", () => {
  const entries = [entry(".env", true), entry(".gitignore", true), entry("readme.md", false)];
  const visible = visibleEntries(entries, "name", "asc", false);

  const pruned = pruneSelectionToVisible(
    {
      selected: new Set([".env", "readme.md"]),
      focused: ".env",
      anchor: ".gitignore",
      renaming: ".env",
    },
    visible,
  );

  expect([...pruned.selected]).toEqual(["readme.md"]);
  expect(pruned.focused).toBeNull();
  expect(pruned.anchor).toBeNull();
  expect(pruned.renaming).toBeNull();
});

test("setShowHidden(false) prunes hidden selection, focus, and anchor and prevents copy/trash", async () => {
  const { enqueued, trashed } = installWindow({
    "/src": [entry(".secret", true), entry("notes.txt", false)],
    "/dst": [],
  });

  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES, showHidden: true });

  await navigate("left", "/src");
  await navigate("right", "/dst");

  selectNames("left", [".secret"]);
  expect(getState().panes.left.selected.has(".secret")).toBe(true);
  expect(getState().panes.left.focused).toBe(".secret");
  expect(getState().panes.left.anchor).toBe(".secret");

  setShowHidden(false);

  const pane = getState().panes.left;
  expect(pane.selected.size).toBe(0);
  expect(pane.focused).toBeNull();
  expect(pane.anchor).toBeNull();

  await copyToOther("left");
  expect(enqueued).toEqual([]);

  await trashSelection("left");
  expect(trashed).toEqual([]);
});

test("setShowHidden(false) keeps visible items selected while dropping hidden ones", async () => {
  const { enqueued } = installWindow({
    "/src": [entry(".secret", true), entry("visible.txt", false)],
    "/dst": [],
  });

  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES, showHidden: true });

  await navigate("left", "/src");
  await navigate("right", "/dst");

  selectNames("left", [".secret", "visible.txt"]);
  setShowHidden(false);

  const pane = getState().panes.left;
  expect([...pane.selected]).toEqual(["visible.txt"]);
  expect(pane.focused).toBeNull();
  expect(pane.anchor).toBeNull();

  await copyToOther("left");
  expect(enqueued).toEqual([{ names: ["visible.txt"], destDir: "/dst" }]);
});

test("applyPreferences with showHidden: false prunes hidden selection", async () => {
  installWindow({
    "/src": [entry(".hidden", true), entry("a.txt", false)],
  });

  setBackend("left", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES, showHidden: true });
  await navigate("left", "/src");

  selectNames("left", [".hidden"]);
  applyPreferences({ ...DEFAULT_PREFERENCES, showHidden: false });

  expect(getState().panes.left.selected.size).toBe(0);
  expect(getState().panes.left.focused).toBeNull();
  expect(getState().panes.left.anchor).toBeNull();
});

test("ops safety net ignores hidden names even if selected directly while showHidden is false", async () => {
  const { enqueued, trashed } = installWindow({
    "/src": [entry(".secret", true), entry("public.txt", false)],
    "/dst": [],
  });

  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES, showHidden: false });

  await navigate("left", "/src");
  await navigate("right", "/dst");

  // Simulate a stale/direct selection containing a hidden entry
  selectNames("left", [".secret"]);
  await copyToOther("left");
  await trashSelection("left");

  expect(enqueued).toEqual([]);
  expect(trashed).toEqual([]);
});
