import type { TransferItemState, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { expect, test } from "bun:test";
import type { DirListing } from "../src/shared/fs/fs.types";

function snapshot(item: TransferItemState, state: TransferJobSnapshot["state"] = "running"): TransferJobSnapshot {
  return {
    id: "job-1",
    state,
    direction: "upload",
    autoPaused: false,
    label: "upload",
    startedAt: Date.now(),
    to: { kind: "sftp", sessionId: "s1" },
    destDir: "/dest",
    totalFiles: 1,
    doneFiles: item === "completed" ? 1 : 0,
    skippedFiles: 0,
    skippedSymlinks: 0,
    totalBytes: 1,
    doneBytes: item === "completed" ? 1 : 0,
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
        state: item,
        paused: false,
        totalFiles: 1,
        doneFiles: item === "completed" ? 1 : 0,
        skippedFiles: 0,
        skippedSymlinks: 0,
        totalBytes: 1,
        doneBytes: item === "completed" ? 1 : 0,
        bytesPerSec: 0,
        speedStats: {
          averageBytesPerSec: 0,
          medianBytesPerSec: 0,
          recentAverageBytesPerSec: 0,
          recentMedianBytesPerSec: 0,
        },
        speedHistory: [],
      },
    ],
  };
}

test("a completed item re-lists the matching pane once, not another session", async () => {
  const listings: string[] = [];
  const listing = (sessionId: string, path: string): DirListing => {
    listings.push(`${sessionId}:${path}`);
    return { path, entries: [], availBytes: null };
  };
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    crane: {
      transfer: {
        onConflict: () => () => {},
        snapshots: async () => [],
        remove: async () => {},
      },
      sftp: { list: async (sessionId: string, path: string) => listing(sessionId, path) },
      fs: { list: async (path: string) => ({ path, entries: [], availBytes: null }), watch: async () => {} },
      folderSize: { invalidate: async () => {} },
    },
  };
  const pane = await import("../src/renderer/src/store/pane.store");
  try {
    const transfer = await import("../src/renderer/src/store/transfer.store");
    pane.setBackend("right", {
      kind: "sftp",
      protocol: "sftp",
      sessionId: "s1",
      host: "h",
      username: "u",
      identity: { protocol: "sftp", host: "h", port: 22, username: "u" },
      status: "connected",
    });
    await pane.navigate("right", "/dest");
    listings.length = 0;

    transfer.handleTransferUpdate(snapshot("pending"));
    transfer.handleTransferUpdate(snapshot("completed"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listings).toEqual(["s1:/dest"]);

    transfer.handleTransferUpdate(snapshot("completed"));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(listings).toEqual(["s1:/dest"]);
  } finally {
    // The store is shared by every file in this bun process.
    pane.setBackend("right", { kind: "none" });
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
