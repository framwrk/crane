/**
 * Runs in its own process: the transfer store listens for events once in the
 * life of the module, and another test file may already have taken that turn.
 */
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import assert from "node:assert/strict";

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

let update: ((snapshot: TransferJobSnapshot) => void) | undefined;
let finishSnapshots: (() => void) | undefined;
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

const pane = await import("../src/renderer/src/store/pane.store");
const transfer = await import("../src/renderer/src/store/transfer.store");
const toastsBefore = pane.getState().toasts.length;
const newToasts = (): ReturnType<typeof pane.getState>["toasts"] => pane.getState().toasts.slice(toastsBefore);
transfer.initTransferEvents();
assert.ok(update);

update?.(failedJob("before-snapshot"));
const panelMessage = transfer.getTransferAnnouncement();
assert.equal(panelMessage, "Transfer failed: Permission denied");
assert.equal(newToasts().length, 0);
assert.equal(transfer.getTransferJobs().length, 1);

finishSnapshots?.();
await new Promise((resolve) => setTimeout(resolve, 0));
assert.equal(transfer.getTransferJobs().length, 1);

pane.setSettingsOpen(true);
update?.(failedJob("dialog-open"));
assert.equal(newToasts().length, 1);
assert.equal(newToasts()[0]?.message, "Transfer failed: Permission denied");
assert.equal(transfer.getTransferAnnouncement(), panelMessage);
assert.equal(transfer.getTransferJobs().length, 2);

pane.setSettingsOpen(false);
assert.equal(transfer.getTransferAnnouncement(), panelMessage);
assert.equal(newToasts().length, 1);

// Toasts dismiss themselves six seconds later. Don't wait for that.
process.exit(0);
