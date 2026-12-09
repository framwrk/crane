import type { DirListing, Entry } from "../src/shared/fs/fs.types";
import { afterEach, expect, test } from "bun:test";
import {
  getState,
  initLiveRefresh,
  navigate,
  requestAutoRefresh,
  setBackend,
  setPaneTerminal,
  setRenaming,
  toggleSelect,
} from "../src/renderer/src/store/pane.store";

const originalWindow = globalThis.window;

afterEach(() => {
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "none" });
  globalThis.window = originalWindow;
});

function entry(name: string, patch: Partial<Entry> = {}): Entry {
  return {
    name,
    path: `/tmp/q/${name}`,
    kind: "file",
    size: 1,
    mtimeMs: 1,
    mode: 0o644,
    hidden: false,
    ...patch,
  };
}

function installWindow(list: (path: string) => Promise<DirListing>): { listings: string[] } {
  const listings: string[] = [];
  globalThis.window = {
    crane: {
      fs: {
        list: (path: string) => {
          listings.push(path);
          return list(path);
        },
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return { listings };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pendingListing(): {
  resolve: (listing: DirListing) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (listing: DirListing) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<DirListing>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  globalThis.window = { crane: { sftp: { list: () => pending } } } as unknown as Window & typeof globalThis;
  setBackend("right", {
    kind: "sftp",
    protocol: "sftp",
    sessionId: "old-session",
    host: "localhost",
    username: "crane",
    status: "connected",
  });
  return { resolve, reject };
}

test("disconnect discards a pending listing and clears loading", async () => {
  const pending = pendingListing();
  const navigation = navigate("right", "/old-server");
  expect(getState().panes.right.loading).toBe(true);

  setBackend("right", { kind: "none" });
  expect(getState().panes.right.loading).toBe(false);
  pending.resolve({ path: "/old-server", entries: [], availBytes: null });

  expect(await navigation).toBe(false);
  expect(getState().panes.right.cwd).toBe("");
  expect(getState().panes.right.history).toEqual([]);
});

test("replacing a backend discards the old listing's error", async () => {
  const pending = pendingListing();
  const navigation = navigate("right", "/old-server");
  setBackend("right", { kind: "local" });
  pending.reject(new Error("Old session closed"));

  expect(await navigation).toBe(false);
  expect(getState().panes.right.error).toBeNull();
  expect(getState().panes.right.loading).toBe(false);
});

test("quiet navigate keeps loading off and emits nothing for an identical listing", async () => {
  const entries = [entry("a.txt")];
  const { listings } = installWindow(async (path) => ({ path, entries, availBytes: 3 }));
  setBackend("left", { kind: "local" });
  expect(await navigate("left", "/tmp/q")).toBe(true);
  const before = getState().panes.left;

  expect(await navigate("left", "/tmp/q", "none", undefined, { quiet: true })).toBe(true);
  expect(listings).toHaveLength(2);
  expect(getState().panes.left).toBe(before);
  expect(getState().panes.left.loading).toBe(false);
  expect(getState().panes.left.error).toBeNull();
});

test("a quiet failure keeps the listing, the selection and a null error", async () => {
  let fail = false;
  const { listings } = installWindow(async (path) => {
    if (fail) throw new Error("gone");
    return { path, entries: [entry("a.txt")], availBytes: 1 };
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  toggleSelect("left", "a.txt");
  fail = true;

  expect(await navigate("left", "/tmp/q", "none", undefined, { quiet: true })).toBe(false);
  await wait(20);
  expect(listings).toHaveLength(2);
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt"]);
  expect(getState().panes.left.selected.has("a.txt")).toBe(true);
  expect(getState().panes.left.error).toBeNull();
  expect(getState().panes.left.loading).toBe(false);
});

test("a quiet listing change keeps surviving selection and focus", async () => {
  let entries = [entry("a.txt"), entry("b.txt")];
  installWindow(async (path) => ({ path, entries, availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  toggleSelect("left", "a.txt");
  entries = [entry("a.txt"), entry("b.txt"), entry("c.txt")];

  await navigate("left", "/tmp/q", "none", undefined, { quiet: true });
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
  expect(getState().panes.left.selected.has("a.txt")).toBe(true);
  expect(getState().panes.left.focused).toBe("a.txt");
});

test("requestAutoRefresh coalesces a burst into one quiet listing", async () => {
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;

  for (let i = 0; i < 5; i++) requestAutoRefresh("left");
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);
  expect(getState().panes.left.loading).toBe(false);
});

test("auto refresh waits for a rename to finish and skips terminal view", async () => {
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;

  setRenaming("left", "a.txt");
  requestAutoRefresh("left");
  await wait(350);
  expect(listings).toHaveLength(0);
  setRenaming("left", null);
  await wait(500);
  expect(listings).toEqual(["/tmp/q"]);

  listings.length = 0;
  setPaneTerminal("left", { view: "terminal" });
  requestAutoRefresh("left");
  await wait(400);
  expect(listings).toHaveLength(0);
  setPaneTerminal("left", { view: "files" });
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);
});

test("local panes watch the shown folder and stop when the backend goes remote", async () => {
  const watches: Array<[string, string | null]> = [];
  let changed: ((e: { path: string }) => void) | undefined;
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  (
    globalThis.window as unknown as { crane: { fs: { watch: unknown; onChanged: unknown } }; addEventListener: unknown }
  ).crane.fs.watch = async (id: string, path: string | null) => {
    watches.push([id, path]);
  };
  (globalThis.window as unknown as { crane: { fs: { onChanged: unknown } } }).crane.fs.onChanged = (
    cb: (e: { path: string }) => void,
  ) => {
    changed = cb;
    return () => {};
  };
  (globalThis.window as unknown as { addEventListener: unknown }).addEventListener = () => {};

  initLiveRefresh();
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  expect(watches).toEqual([["left", "/tmp/q"]]);

  listings.length = 0;
  changed?.({ path: "/tmp/q" });
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);

  setBackend("left", { kind: "none" });
  expect(watches).toEqual([
    ["left", "/tmp/q"],
    ["left", null],
  ]);
});
