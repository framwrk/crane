import { expect, test } from "bun:test";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";

test("a failed transfer does not raise a toast while the transfer bar is visible", async () => {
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
    const now = Date.now();
    update?.({
      id: "job",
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
    });
    expect(pane.getState().toasts).toHaveLength(0);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
