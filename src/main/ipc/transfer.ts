import type { ConflictAction, TransferRequest } from "@shared/transfer/transfer.types";
import { onSessionStatus, sessionManager } from "./sftp";
import { TransferQueue } from "../services/transfer/transfer-queue";
import { assessRecoverability } from "../services/transfer/transfer-recovery-endpoint";
import { broadcast } from "../utils/broadcast";
import { getPreferences } from "../services/prefs-store";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { lazyQueueJournal } from "./transfer-journal-store";
import { listFavorites } from "../services/favorite-store.service";
import { localDropIdentity } from "../services/transfer/local-drop-identity";
import { recordTransferHistory } from "../services/transfer/transfer-history";
import { speedLimitBytesPerSecond } from "@shared/prefs/prefs.utils";
import { transferRateLimiter } from "../services/transfer/transfer-rate-limiter";

const settledListeners: ((jobId: string) => void)[] = [];

/** Main-process subscribers told when a queue job's run and cleanup have finished. */
export function onTransferSettled(listener: (jobId: string) => void): void {
  settledListeners.push(listener);
}

export const transferQueue = new TransferQueue(
  sessionManager,
  {
    onUpdate: (snapshot) => broadcast(ipcContract.transfer.onUpdate, snapshot),
    onConflict: (prompt) => broadcast(ipcContract.transfer.onConflict, prompt),
    record: (job, request) => recordTransferHistory(job, request),
    onSettled: (id) => {
      for (const listener of settledListeners) listener(id);
    },
  },
  7,
  undefined,
  () => {
    const prefs = getPreferences();
    return {
      verification: prefs.verifyCopiedFiles ? "sha256" : "metadata",
      stallTimeoutMs: prefs.transferTimeoutSeconds * 1000,
      maxChannelRetries: prefs.transferMaxRetries,
      speedStatsWindowMs: prefs.speedStatsWindowSeconds * 1000,
    };
  },
  transferRateLimiter,
  lazyQueueJournal,
);

onSessionStatus((event) => transferQueue.handleSessionStatus(event));

/**
 * Queue a copy from a pane selection or an agent. With "Keep unfinished
 * transfers for next launch" on, whether the job can be kept is decided here,
 * once: the setting and endpoint identities at enqueue time are what count.
 */
export function enqueueCopy(
  request: TransferRequest,
  agent: { startedBy?: string; conflictPolicy?: ConflictAction } = {},
): string {
  if (!getPreferences().keepUnfinishedTransfers) return transferQueue.enqueue(request, agent);
  const assessed = assessRecoverability(
    { operation: "copy", origin: "selection", from: request.from, to: request.to },
    sessionManager,
    { listFavorites },
  );
  return assessed.recoverable
    ? transferQueue.enqueue(request, { ...agent, journal: { from: assessed.from, to: assessed.to } })
    : transferQueue.enqueue(request, { ...agent, notRecoverable: assessed.reason });
}

export function registerTransferHandlers(): void {
  transferRateLimiter.setRate(speedLimitBytesPerSecond(getPreferences()));
  handle(ipcContract.transfer.enqueue, (request: TransferRequest) => enqueueCopy(request));
  handle(ipcContract.transfer.pause, (id: string) => transferQueue.pause(id));
  handle(ipcContract.transfer.resume, (id: string) => transferQueue.resume(id));
  handle(ipcContract.transfer.cancel, (id: string) => transferQueue.cancel(id));
  handle(ipcContract.transfer.pauseItem, (id: string, name: string) => transferQueue.pauseItem(id, name));
  handle(ipcContract.transfer.resumeItem, (id: string, name: string) => transferQueue.resumeItem(id, name));
  handle(ipcContract.transfer.cancelItem, (id: string, name: string) => transferQueue.cancelItem(id, name));
  handle(ipcContract.transfer.retry, (id: string) => transferQueue.retry(id));
  handle(ipcContract.transfer.remove, (id: string) => transferQueue.remove(id));
  handle(ipcContract.transfer.resolveConflict, (id: string, action: ConflictAction, applyToAll: boolean) =>
    transferQueue.resolveConflict(id, action, applyToAll),
  );
  handle(ipcContract.transfer.snapshots, () => transferQueue.snapshots());
  handle(ipcContract.transfer.localDropIdentity, (paths: string[], destDir: string) => localDropIdentity(paths, destDir));
}
