import { afterEach, expect, test } from "bun:test";
import { dismissToast, getState, navigate, setBackend } from "../src/renderer/src/store/pane.store";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import type { DirListing } from "../src/shared/fs/fs.types";
import { applyPreferences } from "../src/renderer/src/store/preferences.store";
import { enqueuePaneCopy } from "../src/renderer/src/store/transfer.store";
import { isBlockedPaneDrop } from "../src/renderer/src/lib/drop-paths.utils";

const originalWindow = globalThis.window;

function installWindow(): {
  enqueued: Array<{ sourceBase: string; names: string[]; destDir: string }>;
} {
  const enqueued: Array<{ sourceBase: string; names: string[]; destDir: string }> = [];
  globalThis.window = {
    crane: {
      fs: {
        list: async (path: string): Promise<DirListing> => ({ path, entries: [], availBytes: null }),
      },
      sftp: {
        list: async (_sessionId: string, path: string): Promise<DirListing> => ({ path, entries: [], availBytes: null }),
      },
      transfer: {
        enqueue: async (req: { sourceBase: string; names: string[]; destDir: string }) => {
          enqueued.push({ sourceBase: req.sourceBase, names: req.names, destDir: req.destDir });
          return "job-1";
        },
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return { enqueued };
}

afterEach(() => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES });
  globalThis.window = originalWindow;
});

test("isBlockedPaneDrop rejects dropping a folder onto itself or a descendant on the same endpoint", () => {
  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: "/Users/crane",
      names: ["foo"],
      destDir: "/Users/crane/foo",
    }),
  ).toBe(true);

  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: "/Users/crane",
      names: ["foo"],
      destDir: "/Users/crane/foo/nested",
    }),
  ).toBe(true);

  expect(
    isBlockedPaneDrop({
      from: { kind: "sftp", sessionId: "s1" },
      to: { kind: "sftp", sessionId: "s1" },
      sourceBase: "/home/pallet",
      names: ["docs", "notes.txt"],
      destDir: "/home/pallet/docs",
    }),
  ).toBe(true);
});

test("isBlockedPaneDrop rejects dropping into the identical directory on the same endpoint", () => {
  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: "/Users/crane/work",
      names: ["a.txt"],
      destDir: "/Users/crane/work",
    }),
  ).toBe(true);

  expect(
    isBlockedPaneDrop({
      from: { kind: "sftp", sessionId: "s1" },
      to: { kind: "sftp", sessionId: "s1" },
      sourceBase: "/srv/data/",
      names: ["a.txt"],
      destDir: "/srv/data",
    }),
  ).toBe(true);
});

test("isBlockedPaneDrop allows dropping into a sibling folder or a different endpoint", () => {
  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: "/Users/crane",
      names: ["foo"],
      destDir: "/Users/crane/bar",
    }),
  ).toBe(false);

  // Prefix trap: "foo-bar" starts with "foo" but is not inside "foo/"
  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: "/Users/crane",
      names: ["foo"],
      destDir: "/Users/crane/foo-bar",
    }),
  ).toBe(false);

  // Different endpoints with matching paths are always allowed
  expect(
    isBlockedPaneDrop({
      from: { kind: "local" },
      to: { kind: "sftp", sessionId: "s1" },
      sourceBase: "/tmp/work",
      names: ["foo"],
      destDir: "/tmp/work/foo",
    }),
  ).toBe(false);

  expect(
    isBlockedPaneDrop({
      from: { kind: "sftp", sessionId: "s1" },
      to: { kind: "sftp", sessionId: "s2" },
      sourceBase: "/srv",
      names: ["foo"],
      destDir: "/srv",
    }),
  ).toBe(false);
});

test("enqueuePaneCopy ignores same-pane self-drop and cross-pane same-folder drop, but allows sibling drop", async () => {
  const { enqueued } = installWindow();
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });

  await navigate("left", "/tmp/work");
  await navigate("right", "/tmp/work");

  // Same-pane drop onto self (full path as destDirOverride)
  await enqueuePaneCopy("left", "left", ["folderA"], "/tmp/work/folderA");
  expect(enqueued).toEqual([]);

  // Cross-pane drop onto same directory on same endpoint
  await enqueuePaneCopy("left", "right", ["folderA"]);
  expect(enqueued).toEqual([]);

  // Same-pane drop onto a different folder starts the transfer
  await enqueuePaneCopy("left", "left", ["folderA"], "/tmp/work/folderB");
  expect(enqueued).toEqual([{ sourceBase: "/tmp/work", names: ["folderA"], destDir: "/tmp/work/folderB" }]);
});
