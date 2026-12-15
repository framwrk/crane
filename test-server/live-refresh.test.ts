import type { EndpointRef, TransferItemState, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import {
  type PaneTarget,
  type TrackedItem,
  endpointMatches,
  focusMoved,
  isInside,
  liveRefreshTargets,
  resolveFocus,
  sameEntries,
} from "../src/renderer/src/lib/live-refresh.utils";
import { expect, test } from "bun:test";
import type { Entry } from "../src/shared/fs/fs.types";

function entry(name: string, patch: Partial<Entry> = {}): Entry {
  return {
    name,
    path: `/dest/${name}`,
    kind: "file",
    size: 1,
    mtimeMs: 1,
    mode: 0o644,
    hidden: false,
    ...patch,
  };
}

function backend(sessionId: string): PaneTarget["backend"] {
  return {
    kind: "sftp",
    protocol: "sftp",
    sessionId,
    host: "h",
    username: "u",
    identity: { protocol: "sftp", host: "h", port: 22, username: "u" },
    status: "connected",
  };
}

function remotePane(id: PaneTarget["id"], sessionId: string, cwd: string): PaneTarget {
  return { id, backend: backend(sessionId), cwd };
}

const localPane = (id: PaneTarget["id"], cwd: string): PaneTarget => ({ id, backend: { kind: "local" }, cwd });

function snapshot(patch: Partial<TransferJobSnapshot> = {}): TransferJobSnapshot {
  const now = Date.now();
  return {
    id: "job-1",
    state: "running",
    direction: "upload",
    autoPaused: false,
    label: "upload",
    startedAt: now,
    to: { kind: "sftp", sessionId: "s1" },
    destDir: "/dest",
    totalFiles: 1,
    doneFiles: 0,
    skippedFiles: 0,
    skippedSymlinks: 0,
    totalBytes: 1,
    doneBytes: 0,
    bytesPerSec: 0,
    speedStats: {
      averageBytesPerSec: 0,
      medianBytesPerSec: 0,
      recentAverageBytesPerSec: 0,
      recentMedianBytesPerSec: 0,
    },
    speedHistory: [],
    currentFiles: [],
    errors: [],
    items: [
      {
        name: "a.txt",
        state: "running",
        paused: false,
        totalFiles: 1,
        doneFiles: 0,
        skippedFiles: 0,
        skippedSymlinks: 0,
        totalBytes: 1,
        doneBytes: 0,
        bytesPerSec: 0,
        speedStats: { averageBytesPerSec: 0, medianBytesPerSec: 0, recentAverageBytesPerSec: 0, recentMedianBytesPerSec: 0 },
        speedHistory: [],
      },
    ],
    ...patch,
  };
}

function item(name: string, state: TransferItemState, doneFiles = 0): TransferJobSnapshot["items"][number] {
  return {
    name,
    state,
    paused: false,
    totalFiles: Math.max(doneFiles, 1),
    doneFiles,
    skippedFiles: 0,
    skippedSymlinks: 0,
    totalBytes: 1,
    doneBytes: doneFiles,
    bytesPerSec: 0,
    speedStats: {
      averageBytesPerSec: 0,
      medianBytesPerSec: 0,
      recentAverageBytesPerSec: 0,
      recentMedianBytesPerSec: 0,
    },
    speedHistory: [],
  };
}

const states = (entries: Record<string, TransferItemState>): Map<string, TrackedItem> =>
  new Map(Object.entries(entries).map(([name, state]) => [name, { state, doneFiles: 0 }]));

const progress = (entries: Record<string, TrackedItem>): Map<string, TrackedItem> => new Map(Object.entries(entries));

test("an item reaching a terminal state refreshes only its destination pane", () => {
  const panes = [remotePane("right", "s1", "/dest"), remotePane("left", "s2", "/dest"), remotePane("left", "s1", "/elsewhere")];
  const targets = liveRefreshTargets(states({ "a.txt": "running" }), snapshot({ items: [item("a.txt", "completed")] }), panes);
  expect(targets.now).toEqual(["right"]);
  expect(targets.throttled).toEqual([]);
});

test("a local job matches only local panes", () => {
  const to: EndpointRef = { kind: "local" };
  expect(endpointMatches(to, { kind: "local" })).toBe(true);
  expect(endpointMatches(to, backend("s1"))).toBe(false);
  const targets = liveRefreshTargets(
    states({ "a.txt": "pending" }),
    snapshot({ to, destDir: "/tmp/dest", items: [item("a.txt", "completed")] }),
    [localPane("left", "/tmp/dest"), remotePane("right", "s1", "/tmp/dest")],
  );
  expect(targets.now).toEqual(["left"]);
});

test("an already-terminal item does not refresh again", () => {
  const targets = liveRefreshTargets(states({ "a.txt": "completed" }), snapshot({ items: [item("a.txt", "completed")] }), [
    remotePane("right", "s1", "/dest"),
  ]);
  expect(targets.now).toEqual([]);
});

test("a first snapshot with terminal items is not treated as new progress", () => {
  const targets = liveRefreshTargets(undefined, snapshot({ items: [item("a.txt", "completed")] }), [
    remotePane("right", "s1", "/dest"),
  ]);
  expect(targets.now).toEqual([]);
});

test("a pane inside a folder still being copied refreshes on a throttle", () => {
  const next = snapshot({ items: [item("folder", "running", 2)] });
  const targets = liveRefreshTargets(progress({ folder: { state: "running", doneFiles: 1 } }), next, [
    remotePane("right", "s1", "/dest/folder"),
    remotePane("left", "s1", "/dest/folder/nested"),
    remotePane("left", "s1", "/dest"),
  ]);
  expect(targets.now).toEqual([]);
  expect(targets.throttled).toEqual(["right", "left"]);
});

test("throttled targets require observed progress and a running item", () => {
  const next = snapshot({ items: [item("folder", "running", 2)] });
  expect(liveRefreshTargets(undefined, next, [remotePane("right", "s1", "/dest/folder")]).throttled).toEqual([]);

  // Identical repeated snapshots must not keep refreshing a stalled folder.
  expect(
    liveRefreshTargets(progress({ folder: { state: "running", doneFiles: 2 } }), next, [
      remotePane("right", "s1", "/dest/folder"),
    ]).throttled,
  ).toEqual([]);

  // The first snapshot establishes the baseline; the second one grew.
  const first = liveRefreshTargets(progress({ folder: { state: "running", doneFiles: 0 } }), next, [
    remotePane("right", "s1", "/dest/folder"),
  ]);
  expect(first.throttled).toEqual(["right"]);
});

test("a finished folder item refreshes panes at or inside it", () => {
  const next = snapshot({ items: [item("folder", "completed", 2), item("other", "running", 1)] });
  const targets = liveRefreshTargets(states({ folder: "running", other: "running" }), next, [
    remotePane("right", "s1", "/dest/folder/sub"),
    remotePane("left", "s1", "/dest/folder"),
    remotePane("left", "s1", "/dest/folderish"),
    remotePane("left", "s2", "/dest/folder/sub"),
  ]);
  expect(targets.now).toEqual(["right", "left"]);
  // Nothing is still copying, so there is no throttle pass.
  expect(targets.throttled).toEqual([]);
});

test("sameEntries compares every visible field and keeps order", () => {
  const a = [entry("a", { size: 1, mtimeMs: 10 }), entry("b", { kind: "dir", size: 0, mtimeMs: 20 })];
  const copy = a.map((e) => ({ ...e }));
  expect(sameEntries(a, copy)).toBe(true);
  for (const patch of [
    { size: 1 },
    { mtimeMs: 21 },
    { mode: 0o600 },
    { hidden: true },
    { path: "/dest/other" },
    { kind: "symlink" as const, targetKind: "dir" as const },
  ]) {
    expect(sameEntries(a, [a[0], { ...a[1], ...patch }])).toBe(false);
  }
  expect(sameEntries(a, [a[1], a[0]])).toBe(false);
  expect(sameEntries(a, [a[0]])).toBe(false);
});

test("sameEntries ignores transfer staging files", () => {
  const a = [entry("a.txt"), entry("b.txt")];
  const withStaging = [...a, entry(".crane-1234.crane-part", { hidden: true, size: 10 })];
  expect(sameEntries(a, withStaging)).toBe(true);
  expect(
    sameEntries(
      [...a, entry(".crane-1234.crane-part", { hidden: true, size: 10 })],
      [...a, entry(".crane-1234.crane-part", { hidden: true, size: 900 })],
    ),
  ).toBe(true);
  expect(sameEntries(a, [entry("a.txt"), entry("b.txt"), entry("c.txt")])).toBe(false);
});

test("isInside matches folders on a path boundary", () => {
  expect(isInside("/a/b", "/a/b")).toBe(true);
  expect(isInside("/a/b/c", "/a/b")).toBe(true);
  expect(isInside("/a/bc", "/a/b")).toBe(false);
  expect(isInside("/a/b", "/a/b/")).toBe(true);
});

test("focusMoved ignores an index shift from a new listing", () => {
  expect(focusMoved(null, { cwd: "/a", focused: null, index: -1 })).toBe(true);
  expect(focusMoved(null, { cwd: "/a", focused: "x", index: 3 })).toBe(true);
  expect(focusMoved({ cwd: "/a", focused: "x", index: 3 }, { cwd: "/a", focused: "x", index: 4 })).toBe(false);
  expect(focusMoved({ cwd: "/a", focused: "x", index: 3 }, { cwd: "/a", focused: "y", index: 4 })).toBe(true);
  expect(focusMoved({ cwd: "/a", focused: "x", index: 3 }, { cwd: "/a/b", focused: "x", index: 3 })).toBe(true);
});

test("a focus set before its row is listed scrolls when the row arrives", () => {
  // A move/undo focuses "moved.txt" before the refreshed listing has it.
  const pending = { cwd: "/a", focused: "moved.txt", index: -1 };
  expect(focusMoved(null, pending)).toBe(false);
  // The caller keeps the previous point, so the first listed index is a move.
  expect(focusMoved(null, { ...pending, index: 80 })).toBe(true);
});

test("a focus pending across a loading listing scrolls once when its row arrives", () => {
  const before = { cwd: "/a", focused: null, index: -1 };
  const pending = { cwd: "/a", focused: "moved.txt", index: -1 };
  const step = resolveFocus(before, pending, true);
  expect(step.pending).toBe(true);
  expect(step.point).toBe(before);

  const arrived = resolveFocus(step.point, { ...pending, index: 80 }, false);
  expect(arrived.pending).toBe(false);
  expect(arrived.point?.index).toBe(80);
  expect(arrived.scroll).toBe(true);
});

test("a focus absent from a finished listing retires, so a later create does not scroll", () => {
  const before = { cwd: "/a", focused: null, index: -1 };
  const missing = { cwd: "/a", focused: "moved.txt", index: -1 };
  // The focus was set while the listing was still loading: keep it pending.
  expect(resolveFocus(before, missing, true).pending).toBe(true);

  // The listing completes without the row. The focus point is recorded, so a
  // later file that happens to reuse the name is not a cursor move.
  const retired = resolveFocus(before, missing, false);
  expect(retired).toEqual({ pending: false, point: missing, scroll: false });
  expect(resolveFocus(retired.point, { ...missing, index: 80 }, false).scroll).toBe(false);
});
