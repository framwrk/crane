import type { EndpointRef, TransferItemState, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { type PaneTarget, endpointMatches, liveRefreshTargets, sameEntries } from "../src/renderer/src/lib/live-refresh.utils";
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
  return { kind: "sftp", protocol: "sftp", sessionId, host: "h", username: "u", status: "connected" };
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

const states = (entries: Record<string, TransferItemState>): Map<string, TransferItemState> => new Map(Object.entries(entries));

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
  const targets = liveRefreshTargets(states({ folder: "running" }), next, [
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
  // A pane inside the finished folder is no longer "inside a running item";
  // the job-finished pass still refreshes both panes.
  expect(
    liveRefreshTargets(states({ folder: "running" }), snapshot({ items: [item("folder", "completed", 2)] }), [
      remotePane("right", "s1", "/dest/folder"),
    ]),
  ).toEqual({ now: [], throttled: [] });
});

test("sameEntries compares name, kind, size, mtime and order", () => {
  const a = [entry("a", { size: 1, mtimeMs: 10 }), entry("b", { kind: "dir", size: 0, mtimeMs: 20 })];
  expect(
    sameEntries(
      a,
      a.map((e) => ({ ...e })),
    ),
  ).toBe(true);
  expect(sameEntries(a, [a[0], { ...a[1], size: 1 }])).toBe(false);
  expect(sameEntries(a, [a[0], { ...a[1], mtimeMs: 21 }])).toBe(false);
  expect(sameEntries(a, [a[1], a[0]])).toBe(false);
  expect(sameEntries(a, [a[0]])).toBe(false);
});
