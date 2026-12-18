import { type FavoriteDirectory, type RecoverySessions, endpointBlock } from "./transfer-recovery-endpoint";
import type {
  JournalEndpoint,
  RecoveryCleanupResult,
  RecoveryConnectReason,
  RecoveryDecision,
  RecoveryProblem,
  RecoveryResumeResult,
  RecoveryReviewResult,
  RecoveryReviewSummary,
  RecoverySecrets,
  RecoverySide,
} from "@shared/transfer/transfer-recovery.types";
import {
  type RecoveryDeps,
  type RecoveryFailure,
  type RecoveryReview,
  reconcileRecoveredJob,
  resumeRecoveredJob,
} from "./transfer-recovery";
import { type TransferQueue, isStagingPathFor, statKind } from "./transfer-queue";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { TransferEndpoint } from "./transfer-endpoint";
import type { TransferJournal } from "./transfer-journal";
import { recoveryBlockMessage } from "@shared/transfer/transfer-recovery.utils";

/**
 * Review, resume, and discard of interrupted transfers, on explicit user
 * action only. Listing interrupted jobs never comes through here: launching
 * Crane performs no login and no write. Electron-free; the app wires real
 * sessions and favorites in `ipc/transfer-recovery.ts`.
 */

/** How long Discard may spend removing partial files before the record is kept for a retry. */
export const RECOVERY_CLEANUP_TIMEOUT_MS = 15_000;

type FavoriteEndpoint = Extract<JournalEndpoint, { kind: "favorite" }>;

export interface RecoveryServiceDeps {
  journal: Pick<TransferJournal, "loadForExecution" | "loadForCleanup" | "discard" | "forget" | "clearStaging" | "ownsStaging">;
  favorites: FavoriteDirectory;
  sessions: RecoverySessions & { disconnect(sessionId: string): void };
  /**
   * Connect a saved favorite through the normal path, host-key and
   * certificate checks included. `secret` is a one-time password or key
   * passphrase that is never stored. Throws ENOSECRET when the favorite has
   * no stored secret. Aborting the signal abandons the attempt.
   */
  connect(favoriteId: string, secret: string | undefined, signal: AbortSignal): Promise<string>;
  openEndpoint(ref: EndpointRef): TransferEndpoint;
  queue: Pick<TransferQueue, "enqueueRecovered">;
  cleanupTimeoutMs?: number;
}

interface ActiveReview {
  controller: AbortController;
  sessions: string[];
  review?: RecoveryReview;
}

class ConnectProblem extends Error {
  constructor(readonly problem: RecoveryProblem) {
    super(problem.code);
  }
}

class CleanupTimeout extends Error {}

const OFFLINE_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EHOSTDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

const CERTIFICATE_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/** Sort a connect error into a reason the review can explain. */
export function connectReason(err: unknown): RecoveryConnectReason {
  const code = String((err as NodeJS.ErrnoException)?.code ?? "");
  const message = String((err as Error)?.message ?? "");
  if (/host denied|host key/i.test(message)) return "hostKeyRejected";
  if (CERTIFICATE_CODES.has(code) || /certificate/i.test(message)) return "certificateRejected";
  if (/authentication|auth fail|login incorrect|\b530\b|permission denied/i.test(message)) return "authFailed";
  if (OFFLINE_CODES.has(code) || /timed out|timeout|unreachable|refused|getaddrinfo/i.test(message)) return "offline";
  return "failed";
}

function sideLabel(endpoint: FavoriteEndpoint): string {
  return `${endpoint.username}@${endpoint.host}`;
}

function connectMessage(reason: RecoveryConnectReason, endpoint: FavoriteEndpoint, err: unknown): string {
  const server = sideLabel(endpoint);
  switch (reason) {
    case "hostKeyRejected":
      return `${server}'s host key wasn't trusted, so Crane didn't connect. If the key changed unexpectedly, check with the server's administrator before trusting it.`;
    case "certificateRejected":
      return `${server}'s TLS certificate failed its check, so Crane didn't connect.`;
    case "authFailed":
      return `${server} refused the saved sign-in.`;
    case "offline":
      return `Crane couldn't reach ${server}. Check that the server is online, then review again.`;
    case "failed":
      return `Crane couldn't connect to ${server}: ${(err as Error)?.message ?? "unknown error"}`;
  }
}

function isMissingSecret(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOSECRET";
}

function isPassphraseError(err: unknown): boolean {
  return /passphrase|encrypted private/i.test(String((err as Error)?.message ?? ""));
}

/** App-owned text for a reconciliation that could not produce a review. */
export function recoveryFailureMessage(failure: RecoveryFailure): string {
  const side = (s: RecoverySide): string => (s === "source" ? "source" : "destination");
  switch (failure.code) {
    case "notFound":
      return "This transfer's record is gone.";
    case "malformed":
      return "This transfer's record is damaged and can only be discarded.";
    case "newerVersion":
      return "This transfer was saved by a newer version of Crane and can only be discarded here.";
    case "terminal":
      return "This transfer already finished or was canceled.";
    case "manifestIncomplete":
      return "Crane quit before it finished listing this transfer's files, so there's nothing to resume. Discard it and start the transfer again.";
    case "cleanupPending":
      return "This transfer was discarded and is waiting for its partial files to be removed.";
    case "blocked":
      return failure.blocks.map(recoveryBlockMessage).join(" ");
    case "rebind":
      return `The ${side(failure.side)} connection isn't the server this transfer was saved with.`;
    case "rootUnavailable":
      return `The ${side(failure.side)} folder isn't available. If it's on a removable or network volume, connect it and review again.`;
    case "pathChanged":
      return `A folder on the ${side(failure.side)} side was replaced since the transfer stopped: ${failure.relPath}`;
    case "invalidRecord":
      return `This transfer's record has an unexpected path for ${failure.relPath} and can only be discarded.`;
  }
}

function summaryOf(review: RecoveryReview, endpoints: { from: JournalEndpoint; to: JournalEndpoint }): RecoveryReviewSummary {
  return {
    jobId: review.jobId,
    from: endpoints.from,
    to: endpoints.to,
    sourceBase: review.sourceBase,
    destDir: review.destDir,
    names: [...review.names],
    files: review.files.map((file) => ({
      relPath: file.relPath,
      status: file.status,
      ...(file.reason ? { reason: file.reason } : {}),
      allowed: [...file.allowed],
      size: file.source?.size ?? null,
    })),
    totals: { ...review.totals },
    staleStagingFiles: review.staleStaging.length,
  };
}

export class TransferRecoveryService {
  private reviews = new Map<string, ActiveReview>();
  /** Sessions a resumed job runs on, disconnected once that job settles. */
  private running = new Map<string, string[]>();

  constructor(private deps: RecoveryServiceDeps) {}

  private reconcileDeps(): RecoveryDeps {
    return {
      journal: this.deps.journal,
      favorites: this.deps.favorites,
      sessions: this.deps.sessions,
      openEndpoint: (ref) => this.deps.openEndpoint(ref),
    };
  }

  private disconnectAll(sessions: readonly string[]): void {
    for (const id of new Set(sessions)) {
      try {
        this.deps.sessions.disconnect(id);
      } catch {
        // Already gone.
      }
    }
  }

  /**
   * Connect one side. A missing or refused secret asks for a one-time one;
   * any other failure names its cause. Both sides of the same favorite share
   * one session.
   */
  private async connectSide(
    side: RecoverySide,
    endpoint: JournalEndpoint,
    secrets: RecoverySecrets,
    signal: AbortSignal,
    opened: Map<string, string>,
  ): Promise<EndpointRef> {
    if (endpoint.kind === "local") return { kind: "local" };
    const existing = opened.get(endpoint.favoriteId);
    if (existing) return { kind: "sftp", sessionId: existing };
    const favorite = this.deps.favorites.listFavorites().find((f) => f.id === endpoint.favoriteId);
    const kind = favorite?.authMethod === "key" ? "passphrase" : "password";
    const secret = secrets[side];
    try {
      const sessionId = await this.deps.connect(endpoint.favoriteId, secret, signal);
      opened.set(endpoint.favoriteId, sessionId);
      return { kind: "sftp", sessionId };
    } catch (err) {
      if (signal.aborted) throw err;
      const reason = connectReason(err);
      const asksForSecret =
        (isMissingSecret(err) && favorite?.authMethod === "password") ||
        (kind === "passphrase" && isPassphraseError(err)) ||
        (reason === "authFailed" && secret !== undefined && favorite?.authMethod !== "agent");
      if (asksForSecret) {
        throw new ConnectProblem({
          code: "needsSecret",
          side,
          kind,
          host: endpoint.host,
          username: endpoint.username,
          rejected: secret !== undefined,
        });
      }
      if (isMissingSecret(err)) {
        throw new ConnectProblem({ code: "connectFailed", side, reason: "failed", message: (err as Error).message });
      }
      throw new ConnectProblem({ code: "connectFailed", side, reason, message: connectMessage(reason, endpoint, err) });
    }
  }

  /**
   * Reconnect both sides and check the saved file list, read-only. Nothing is
   * written to either side or to the record. A second review of the same job
   * replaces the first.
   */
  async review(jobId: string, secrets: RecoverySecrets = {}): Promise<RecoveryReviewResult> {
    this.cancelReview(jobId);
    const loaded = this.deps.journal.loadForExecution(jobId);
    if (!loaded.ok) {
      const failure: RecoveryFailure =
        loaded.reason === "blocked" ? { code: "blocked", blocks: loaded.blocks } : { code: loaded.reason };
      return { ok: false, problem: { code: "unavailable", message: recoveryFailureMessage(failure) } };
    }
    const job = loaded.job;
    if (job.state === "enumerating") {
      return { ok: false, problem: { code: "unavailable", message: recoveryFailureMessage({ code: "manifestIncomplete" }) } };
    }
    if (job.state === "cleanupPending") {
      return { ok: false, problem: { code: "unavailable", message: recoveryFailureMessage({ code: "cleanupPending" }) } };
    }

    const active: ActiveReview = { controller: new AbortController(), sessions: [] };
    this.reviews.set(jobId, active);
    const signal = active.controller.signal;
    const opened = new Map<string, string>();
    const finish = (result: RecoveryReviewResult): RecoveryReviewResult => {
      if (!result.ok || this.reviews.get(jobId) !== active) {
        this.disconnectAll([...opened.values()]);
        if (this.reviews.get(jobId) === active) this.reviews.delete(jobId);
      }
      return result;
    };
    try {
      const from = await this.connectSide("source", job.from, secrets, signal, opened);
      active.sessions = [...opened.values()];
      const to = await this.connectSide("destination", job.to, secrets, signal, opened);
      active.sessions = [...opened.values()];
      signal.throwIfAborted();
      const result = await reconcileRecoveredJob(this.reconcileDeps(), jobId, { from, to }, signal);
      if (!result.ok) {
        return finish({ ok: false, problem: { code: "unavailable", message: recoveryFailureMessage(result.failure) } });
      }
      if (this.reviews.get(jobId) !== active) {
        return finish({ ok: false, problem: { code: "unavailable", message: "The review was canceled." } });
      }
      active.review = result.review;
      return finish({ ok: true, review: summaryOf(result.review, { from: job.from, to: job.to }) });
    } catch (err) {
      if (err instanceof ConnectProblem) return finish({ ok: false, problem: err.problem });
      if (signal.aborted) return finish({ ok: false, problem: { code: "unavailable", message: "The review was canceled." } });
      return finish({
        ok: false,
        problem: { code: "unavailable", message: `The review couldn't finish: ${(err as Error).message}` },
      });
    }
  }

  /** Stop a review in progress or close a finished one, and disconnect its sessions. */
  cancelReview(jobId: string): void {
    const active = this.reviews.get(jobId);
    if (!active) return;
    this.reviews.delete(jobId);
    active.controller.abort();
    this.disconnectAll(active.sessions);
  }

  /**
   * Resume exactly what was reviewed, with a decision for every conflict.
   * The record and both bindings are checked again first.
   */
  resume(jobId: string, decisions: Readonly<Record<string, RecoveryDecision>>): RecoveryResumeResult {
    const active = this.reviews.get(jobId);
    if (!active?.review) return { ok: false, message: "Review this transfer again before resuming it." };
    let queueJobId: string;
    try {
      queueJobId = resumeRecoveredJob(
        { ...this.reconcileDeps(), queue: this.deps.queue },
        active.review,
        new Map(Object.entries(decisions)),
      );
    } catch (err) {
      return { ok: false, message: (err as Error).message };
    }
    this.reviews.delete(jobId);
    this.running.set(queueJobId, active.sessions);
    return { ok: true, queueJobId };
  }

  /** Called when a queue job settles; a resumed job's review sessions close with it. */
  jobSettled(queueJobId: string): void {
    const sessions = this.running.get(queueJobId);
    if (!sessions) return;
    this.running.delete(queueJobId);
    this.disconnectAll(sessions);
  }

  /**
   * Discard a job. A record with no partial files is removed at once.
   * Otherwise it becomes cleanupPending and Crane tries, within a time limit,
   * to remove exactly the partial files it recorded.
   */
  async discard(jobId: string, secrets: RecoverySecrets = {}): Promise<RecoveryCleanupResult> {
    this.cancelReview(jobId);
    const result = this.deps.journal.discard(jobId);
    if (result.removed) return { status: "removed" };
    return this.cleanup(jobId, secrets);
  }

  /** Forget a record without removing anything, leaving any partial files in place. */
  forget(jobId: string): void {
    this.cancelReview(jobId);
    this.deps.journal.forget(jobId);
  }

  /**
   * Remove the recorded partial files of a discarded job, then the record.
   * Only a path the record still owns, that has the shape of this job's
   * staging name, and that is a plain file is removed: never a final file,
   * never a folder, never anything found by name alone.
   */
  async cleanup(jobId: string, secrets: RecoverySecrets = {}): Promise<RecoveryCleanupResult> {
    const loaded = this.deps.journal.loadForCleanup(jobId);
    if (!loaded.ok) {
      // A missing record has nothing to clean; an unreadable one's paths are never trusted.
      if (loaded.reason === "notFound") return { status: "removed" };
      this.deps.journal.forget(jobId);
      return { status: "removed" };
    }
    const job = loaded.job;
    const pending = (problem: RecoveryProblem): RecoveryCleanupResult => ({ status: "cleanupPending", problem });
    const favoritesById = new Map(this.deps.favorites.listFavorites().map((f) => [f.id, f]));
    const block = endpointBlock(job.to, favoritesById);
    if (block) {
      return pending({
        code: "unavailable",
        message: `${recoveryBlockMessage({ side: "destination", code: block })} Crane won't remove partial files there. Forget this transfer to remove its record.`,
      });
    }
    const owned = job.files.flatMap((file) =>
      file.stagingPath && isStagingPathFor(job.destDir, file.relPath, file.stagingPath)
        ? [{ relPath: file.relPath, stagingPath: file.stagingPath }]
        : [],
    );

    const controller = new AbortController();
    const opened = new Map<string, string>();
    let endpoint: TransferEndpoint | undefined;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new CleanupTimeout());
      }, this.deps.cleanupTimeoutMs ?? RECOVERY_CLEANUP_TIMEOUT_MS);
    });
    const removed: { relPath: string; stagingPath: string }[] = [];
    try {
      await Promise.race([
        (async () => {
          const ref = await this.connectSide("destination", job.to, secrets, controller.signal, opened);
          endpoint = this.deps.openEndpoint(ref);
          for (const file of owned) {
            controller.signal.throwIfAborted();
            if (!this.deps.journal.ownsStaging(jobId, file.relPath, file.stagingPath)) continue;
            const stat = await endpoint.statOrNull(file.stagingPath);
            if (stat && statKind(stat) !== "file") continue;
            if (stat) await endpoint.removeFile(file.stagingPath);
            removed.push(file);
          }
        })(),
        timeout,
      ]);
    } catch (err) {
      this.saveRemoved(jobId, removed);
      if (err instanceof ConnectProblem) return pending(err.problem);
      if (err instanceof CleanupTimeout) {
        return pending({
          code: "timedOut",
          message: "Removing partial files took too long. The transfer stays listed so you can retry or forget it.",
        });
      }
      return pending({ code: "unavailable", message: `Some partial files couldn't be removed: ${(err as Error).message}` });
    } finally {
      clearTimeout(timer);
      endpoint?.dispose();
      this.disconnectAll([...opened.values()]);
    }
    this.saveRemoved(jobId, removed);
    const after = this.deps.journal.discard(jobId);
    if (after.removed) return { status: "removed" };
    return pending({
      code: "unavailable",
      message:
        "Some partial files are no longer plain files, so Crane left them alone. Forget this transfer to remove its record.",
    });
  }

  private saveRemoved(jobId: string, removed: readonly { relPath: string; stagingPath: string }[]): void {
    try {
      this.deps.journal.clearStaging(jobId, removed);
    } catch {
      // The record keeps these paths; a retry finds them already gone.
    }
  }
}
