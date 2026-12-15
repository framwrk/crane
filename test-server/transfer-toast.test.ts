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
    to: { kind: "sftp", sessionId: "s1" },
    destDir: "/home/crane",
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
    errors: [{ relPath: "", message: "Permission denied" }],
    items: [],
  };
}

test("failed transfers announce from exactly one live region, including before the initial snapshot", async () => {
  let update: ((snapshot: TransferJobSnapshot) => void) | undefined;
  let finishSnapshots: (() => void) | undefined;
  const previousWindow = globalThis.window;
  (globalThis as { window?: unknown }).window = {
    crane: {
      transfer: {
        onUpdate: (callback: (snapshot: TransferJobSnapshot) => void) => {
          update = callback;
          return () => {};
        },
        onConflict: () => () => {},
        snapshots: () =>
          new Promise((resolve) => {
            finishSnapshots = () => resolve([]);
          }),
      },
    },
  };
  try {
    const pane = await import("../src/renderer/src/store/pane.store");
    const transfer = await import("../src/renderer/src/store/transfer.store");
    const toastsBefore = pane.getState().toasts.length;
    const newToasts = (): ReturnType<typeof pane.getState>["toasts"] => pane.getState().toasts.slice(toastsBefore);
    transfer.initTransferEvents();
    expect(update).toBeDefined();

    update?.(failedJob("before-snapshot"));
    const panelMessage = transfer.getTransferAnnouncement();
    expect(panelMessage).toBe("Transfer failed: Permission denied");
    expect(newToasts()).toHaveLength(0);
    expect(transfer.getTransferJobs()).toHaveLength(1);

    finishSnapshots?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(transfer.getTransferJobs()).toHaveLength(1);

    pane.setSettingsOpen(true);
    update?.(failedJob("dialog-open"));
    expect(newToasts()).toHaveLength(1);
    expect(newToasts()[0]?.message).toBe("Transfer failed: Permission denied");
    expect(transfer.getTransferAnnouncement()).toBe(panelMessage);
    expect(transfer.getTransferJobs()).toHaveLength(2);

    pane.setSettingsOpen(false);
    expect(transfer.getTransferAnnouncement()).toBe(panelMessage);
    expect(newToasts()).toHaveLength(1);
  } finally {
    if (previousWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = previousWindow;
  }
});
