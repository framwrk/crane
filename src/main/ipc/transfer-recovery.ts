import type { RecoveryDecision, RecoverySecrets } from "@shared/transfer/transfer-recovery.types";
import { getFavorite, listFavorites } from "../services/favorite-store.service";
import { onTransferSettled, transferQueue } from "./transfer";
import { TransferRecoveryService } from "../services/transfer/transfer-recovery-service";
import { favoriteProfile } from "./favorite";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { makeEndpoint } from "../services/transfer/transfer-endpoint";
import { randomUUID } from "crypto";
import { sessionManager } from "./sftp";
import { transferJournal } from "./transfer-journal-store";

let service: TransferRecoveryService | null = null;

/** Review, resume and discard, created on first use so launching never connects. */
export function transferRecovery(): TransferRecoveryService {
  service ??= new TransferRecoveryService({
    journal: transferJournal(),
    favorites: { listFavorites },
    sessions: sessionManager,
    connect: async (favoriteId, secret, signal) => {
      const favorite = getFavorite(favoriteId);
      if (!favorite) throw new Error("Favorite not found");
      const attemptId = randomUUID();
      const abandon = (): void => sessionManager.cancelConnect(attemptId);
      signal.addEventListener("abort", abandon, { once: true });
      try {
        const { sessionId } = await sessionManager.connect(favoriteProfile(favorite, secret), attemptId);
        if (signal.aborted) {
          sessionManager.disconnect(sessionId);
          signal.throwIfAborted();
        }
        return sessionId;
      } finally {
        signal.removeEventListener("abort", abandon);
      }
    },
    openEndpoint: (ref) => makeEndpoint(sessionManager, ref),
    queue: transferQueue,
  });
  return service;
}

function invalid(message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = "EINVAL";
  return err;
}

function parseJobId(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 256) throw invalid("Invalid transfer id");
  return value;
}

function parseSecrets(value: unknown): RecoverySecrets {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw invalid("Invalid sign-in details");
  const secrets: RecoverySecrets = {};
  for (const [key, secret] of Object.entries(value)) {
    if ((key !== "source" && key !== "destination") || typeof secret !== "string" || secret.length > 4096) {
      throw invalid("Invalid sign-in details");
    }
    secrets[key] = secret;
  }
  return secrets;
}

function parseDecisions(value: unknown): Record<string, RecoveryDecision> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("Invalid decisions");
  const decisions: Record<string, RecoveryDecision> = {};
  for (const [relPath, decision] of Object.entries(value)) {
    if (decision !== "recopy" && decision !== "skip") throw invalid("Invalid decisions");
    decisions[relPath] = decision;
  }
  return decisions;
}

export function registerTransferRecoveryHandlers(): void {
  // A resumed job's review sessions close once it finishes (not while a retry of it runs).
  onTransferSettled((id) => {
    if (!transferQueue.isUnfinished(id)) service?.jobSettled(id);
  });
  // Read-only: reads the local database and nothing else.
  handle(ipcContract.transferRecovery.list, () => transferJournal().listInterrupted());
  handle(ipcContract.transferRecovery.review, (id: unknown, secrets: unknown) =>
    transferRecovery().review(parseJobId(id), parseSecrets(secrets)),
  );
  handle(ipcContract.transferRecovery.cancelReview, (id: unknown) => transferRecovery().cancelReview(parseJobId(id)));
  handle(ipcContract.transferRecovery.resume, (id: unknown, decisions: unknown) =>
    transferRecovery().resume(parseJobId(id), parseDecisions(decisions)),
  );
  handle(ipcContract.transferRecovery.discard, (id: unknown, secrets: unknown) =>
    transferRecovery().discard(parseJobId(id), parseSecrets(secrets)),
  );
  handle(ipcContract.transferRecovery.retryCleanup, (id: unknown, secrets: unknown) =>
    transferRecovery().cleanup(parseJobId(id), parseSecrets(secrets)),
  );
  handle(ipcContract.transferRecovery.forget, (id: unknown) => transferRecovery().forget(parseJobId(id)));
}
