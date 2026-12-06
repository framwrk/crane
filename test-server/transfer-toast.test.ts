import { expect, test } from "bun:test";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";

function failedJob(id: string): TransferJobSnapshot {
  const now = Date.now();
  return {
    id,
    state: "failed",
    direction: "upload",
    autoPaused: false,
    label: "1 item → /home/crane",
    startedAt: now - 1000,
    finishedAt: now,
    destDir: "/home/crane",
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
    errors: [{ relPath: "", message: "Permission denied" }],
    items: [],
  };
}

test("failed transfers toast only while a modal covers the transfer UI", async () => {
  let update: ((snapshot: TransferJobSnapshot) => void) | undefined;
  const previousWindow = globalThis.window;
  (globalThis as { window?: unknown }).window = {
    crane: {
      transfer: {
        onUpdate: (callback: (snapshot: TransferJobSnapshot) => void) => {
          update = callback;
          return () => {};
        },
        onConflict: () => () => {},
        snapshots: async () => [],
      },
    },
  };
  try {
    const pane = await import("../src/renderer/src/store/pane.store");
    const transfer = await import("../src/renderer/src/store/transfer.store");
    transfer.initTransferEvents();
    expect(update).toBeDefined();

    update?.(failedJob("no-dialog"));
    expect(pane.getState().toasts).toHaveLength(0);
    expect(transfer.getTransferAnnouncement()).toContain("Permission denied");

    pane.setSettingsOpen(true);
    update?.(failedJob("dialog-open"));
    expect(pane.getState().toasts).toHaveLength(1);
    expect(pane.getState().toasts[0]?.message).toContain("Permission denied");
    pane.setSettingsOpen(false);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
