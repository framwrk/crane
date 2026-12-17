import type { EndpointRef, TransferVerificationMode } from "@shared/transfer/transfer.types";
import { type FavoriteDirectory, type RebindProblem, type RecoverySessions, rebindProblem } from "./transfer-recovery-endpoint";
import type { JournalEndpoint, RecoveryBlock } from "@shared/transfer/transfer-recovery.types";
import type { JournalFile, JournalJob, TransferJournal } from "./transfer-journal";
import {
  type JournaledEndpoints,
  type RecoveredCopy,
  type RecoveredFile,
  type TransferQueue,
  isFinalPathFor,
  isStagingPathFor,
  statKind,
} from "./transfer-queue";
import { type TransferEndpoint, joinPath } from "./transfer-endpoint";
import type { ComparisonObservation } from "@shared/comparison/comparison.types";
import { digestEndpoint } from "./transfer-verification";

/**
 * Reconciliation of a journaled job after a restart. Review is read-only: it
 * binds the record to new sessions, checks both roots and every recorded path
 * again, and compares completed files by content, one file at a time. Nothing
 * is written to either endpoint or to the journal until the user approves a
 * decision for every file that needs one and the queue resumes the job.
 */

export interface RecoveryDeps {
  journal: Pick<TransferJournal, "loadForExecution">;
  favorites: FavoriteDirectory;
  sessions: RecoverySessions;
  /** Opens an endpoint for a bound ref; disposed when review ends. */
  openEndpoint: (ref: EndpointRef) => TransferEndpoint;
}

/**
 * Why a file needs a decision.
 * - destinationExists: an unfinished file's destination path is taken.
 * - destinationMissing: a completed file's destination is gone.
 * - destinationMismatch: the destination's content differs from the source.
 * - destinationNotFile / sourceNotFile: a folder, link or special file is there now.
 * - sourceMissing: the source is gone; only skipping is possible.
 * - sourceChanged: the source differs from what the job recorded.
 * - sourceUnreadable / destinationUnreadable: reading for the check failed.
 * - changedDuringCheck: a side changed while it was being read.
 */
export type RecoveryFileReason =
  | "destinationExists"
  | "destinationMissing"
  | "destinationMismatch"
  | "destinationNotFile"
  | "sourceMissing"
  | "sourceNotFile"
  | "sourceChanged"
  | "sourceUnreadable"
  | "destinationUnreadable"
  | "changedDuringCheck";

export type RecoveryDecision = "recopy" | "skip";

/**
 * - retain: content verified equal; kept without copying.
 * - copy: unfinished, destination absent; copied from byte zero.
 * - decide: needs an explicit decision before resuming.
 */
export interface ReviewedFile {
  relPath: string;
  status: "retain" | "copy" | "decide";
  reason?: RecoveryFileReason;
  allowed: readonly RecoveryDecision[];
  finalPath: string;
  source: ComparisonObservation | null;
  destination: ComparisonObservation | null;
}

export interface RecoveryReview {
  jobId: string;
  journalUpdatedAt: number;
  from: EndpointRef;
  to: EndpointRef;
  endpoints: JournaledEndpoints;
  sourceBase: string;
  destDir: string;
  names: string[];
  verification: TransferVerificationMode;
  dirs: string[];
  files: ReviewedFile[];
  staleStaging: { relPath: string; stagingPath: string }[];
  totals: { retainFiles: number; retainBytes: number; copyFiles: number; copyBytes: number; decideFiles: number };
}

export type RecoveryFailure =
  | { code: "notFound" | "malformed" | "newerVersion" | "terminal" | "manifestIncomplete" | "cleanupPending" }
  | { code: "blocked"; blocks: RecoveryBlock[] }
  | { code: "rebind"; side: "source" | "destination"; problem: RebindProblem }
  | { code: "rootUnavailable"; side: "source" | "destination" }
  | { code: "pathChanged"; side: "source" | "destination"; relPath: string }
  | { code: "invalidRecord"; relPath: string };

export type ReconcileResult = { ok: true; review: RecoveryReview } | { ok: false; failure: RecoveryFailure };

class RecoveryFailed extends Error {
  constructor(readonly failure: RecoveryFailure) {
    super(failure.code);
  }
}

interface Version {
  size: number;
  mtimeMs: number;
  etag?: string;
}

/** The most precise version a side offers; null when the path is gone. */
async function versionOf(endpoint: TransferEndpoint, path: string): Promise<Version | null> {
  const stat = await endpoint.statOrNull(path);
  if (!stat || statKind(stat) !== "file") return null;
  if (!endpoint.fileVersion) return { size: stat.size, mtimeMs: stat.mtimeMs, ...(stat.etag ? { etag: stat.etag } : {}) };
  return endpoint.fileVersion(path);
}

function sameVersion(a: Version | null, b: Version | null): boolean {
  return !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs && a.etag === b.etag;
}

/** In the form TransferQueue checks again at resume, at the precision it was read. */
function observe(endpoint: TransferEndpoint, version: Version): ComparisonObservation {
  return { kind: "file", size: version.size, mtimeMs: version.mtimeMs, timePrecisionMs: endpoint.fileVersion ? 1000 : 1 };
}

function isAbort(err: unknown): boolean {
  return (err as Error)?.name === "AbortError";
}

function bindFailure(
  job: JournalJob,
  refs: { from: EndpointRef; to: EndpointRef },
  deps: RecoveryDeps,
): RecoveryFailure | null {
  const favorites = new Map(deps.favorites.listFavorites().map((favorite) => [favorite.id, favorite]));
  const sides: ["source" | "destination", JournalEndpoint, EndpointRef][] = [
    ["source", job.from, refs.from],
    ["destination", job.to, refs.to],
  ];
  for (const [side, endpoint, ref] of sides) {
    const problem = rebindProblem(endpoint, ref, deps.sessions, favorites);
    if (problem) return { code: "rebind", side, problem };
  }
  return null;
}

function loadRunnable(deps: RecoveryDeps, jobId: string): JournalJob {
  const loaded = deps.journal.loadForExecution(jobId);
  if (!loaded.ok) {
    throw new RecoveryFailed(
      loaded.reason === "blocked" ? { code: "blocked", blocks: loaded.blocks } : { code: loaded.reason },
    );
  }
  if (loaded.job.state === "enumerating") throw new RecoveryFailed({ code: "manifestIncomplete" });
  if (loaded.job.state === "cleanupPending") throw new RecoveryFailed({ code: "cleanupPending" });
  return loaded.job;
}

/** Every proper folder prefix of relPath, parent first. */
function prefixes(relPath: string): string[] {
  const parts = relPath.split("/");
  return parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
}

/**
 * Check that a root is a real folder and that no recorded folder on the way
 * to a file became a link or a file. A missing folder is fine: the source
 * files under it are reported missing, and the destination is created again.
 */
async function checkPaths(
  endpoint: TransferEndpoint,
  side: "source" | "destination",
  root: string,
  relPaths: readonly string[],
  signal: AbortSignal,
): Promise<void> {
  const rootStat = await endpoint.statOrNull(root);
  if (!rootStat || statKind(rootStat) !== "dir") throw new RecoveryFailed({ code: "rootUnavailable", side });
  const checked = new Set<string>();
  for (const relPath of relPaths) {
    for (const dir of prefixes(relPath)) {
      if (checked.has(dir)) continue;
      signal.throwIfAborted();
      checked.add(dir);
      const stat = await endpoint.statOrNull(joinPath(root, dir));
      if (stat && statKind(stat) !== "dir") throw new RecoveryFailed({ code: "pathChanged", side, relPath: dir });
    }
  }
}

interface Sides {
  from: TransferEndpoint;
  to: TransferEndpoint;
  job: JournalJob;
  signal: AbortSignal;
}

function decide(
  file: JournalFile,
  finalPath: string,
  reason: RecoveryFileReason,
  extra: Partial<ReviewedFile> = {},
): ReviewedFile {
  // Recopy needs a source read review can hand to the queue, and never replaces a folder or link.
  const skipOnly = !extra.source || reason === "sourceMissing" || reason === "sourceNotFile" || reason === "destinationNotFile";
  return {
    relPath: file.relPath,
    status: "decide",
    reason,
    allowed: skipOnly ? ["skip"] : ["recopy", "skip"],
    finalPath,
    source: null,
    destination: null,
    ...extra,
  };
}

/** Read one side's digest with a version check on each side of the read. */
async function digestStable(
  endpoint: TransferEndpoint,
  path: string,
  size: number,
  signal: AbortSignal,
): Promise<{ digest: string; version: Version } | "changed" | "unreadable"> {
  try {
    const before = await versionOf(endpoint, path);
    if (!before || before.size !== size) return "changed";
    const digest = await digestEndpoint(endpoint, path, size, signal, () => {});
    const after = await versionOf(endpoint, path);
    return sameVersion(before, after) ? { digest, version: after! } : "changed";
  } catch (err) {
    if (isAbort(err) || signal.aborted) throw err;
    return "unreadable";
  }
}

async function reviewFile(sides: Sides, file: JournalFile): Promise<ReviewedFile> {
  const { from, to, job, signal } = sides;
  const finalPath = file.finalPath ?? joinPath(job.destDir, file.relPath);
  const sourcePath = joinPath(job.sourceBase, file.relPath);
  const recorded = file.state === "completed" || file.state === "commitIntent";

  let sourceStat;
  try {
    sourceStat = await from.statOrNull(sourcePath);
  } catch (err) {
    if (isAbort(err) || signal.aborted) throw err;
    return decide(file, finalPath, "sourceUnreadable");
  }
  if (!sourceStat) return decide(file, finalPath, "sourceMissing");
  if (statKind(sourceStat) !== "file") return decide(file, finalPath, "sourceNotFile");

  let destStat;
  try {
    destStat = await to.statOrNull(finalPath);
  } catch (err) {
    if (isAbort(err) || signal.aborted) throw err;
    return decide(file, finalPath, "destinationUnreadable");
  }
  if (destStat && statKind(destStat) !== "file") return decide(file, finalPath, "destinationNotFile");

  let sourceVersion: Version | null;
  let destVersion: Version | null;
  try {
    sourceVersion = await versionOf(from, sourcePath);
  } catch (err) {
    if (isAbort(err) || signal.aborted) throw err;
    return decide(file, finalPath, "sourceUnreadable");
  }
  if (!sourceVersion) return decide(file, finalPath, "changedDuringCheck");
  try {
    destVersion = destStat ? await versionOf(to, finalPath) : null;
  } catch (err) {
    if (isAbort(err) || signal.aborted) throw err;
    return decide(file, finalPath, "destinationUnreadable");
  }
  if (destStat && !destVersion) return decide(file, finalPath, "changedDuringCheck");
  const source = observe(from, sourceVersion);
  const destination = destVersion ? observe(to, destVersion) : null;
  const copy: ReviewedFile = { relPath: file.relPath, status: "copy", allowed: [], finalPath, source, destination: null };

  if (!destination) {
    // Nothing is at the destination, so copying overwrites nothing. A
    // completed file whose copy was removed is the user's call.
    return file.state === "completed" ? decide(file, finalPath, "destinationMissing", { source }) : copy;
  }
  if (!recorded) return decide(file, finalPath, "destinationExists", { source, destination });

  // Completed or commit-intent: keep only on equal content, never on size alone.
  if (file.size !== null && sourceVersion.size !== file.size) {
    return decide(file, finalPath, "sourceChanged", { source, destination });
  }
  if (destination.size !== source.size) return decide(file, finalPath, "destinationMismatch", { source, destination });
  // Sequential: one read at a time, so review never exceeds the pool a copy uses.
  const sourceRead = await digestStable(from, sourcePath, source.size, signal);
  if (sourceRead === "unreadable") return decide(file, finalPath, "sourceUnreadable", { source, destination });
  if (sourceRead === "changed") return decide(file, finalPath, "changedDuringCheck", { source, destination });
  const destRead = await digestStable(to, finalPath, destination.size, signal);
  if (destRead === "unreadable") return decide(file, finalPath, "destinationUnreadable", { source, destination });
  if (destRead === "changed") return decide(file, finalPath, "changedDuringCheck", { source, destination });
  const checkedSource = observe(from, sourceRead.version);
  const checkedDest = observe(to, destRead.version);
  if (file.expectedDigest && sourceRead.digest !== file.expectedDigest) {
    return decide(file, finalPath, "sourceChanged", { source: checkedSource, destination: checkedDest });
  }
  if (sourceRead.digest !== destRead.digest) {
    return decide(file, finalPath, "destinationMismatch", { source: checkedSource, destination: checkedDest });
  }
  return { relPath: file.relPath, status: "retain", allowed: [], finalPath, source: checkedSource, destination: checkedDest };
}

/**
 * Review a journaled job on new sessions. Read-only: it never writes to an
 * endpoint or the journal, and it can be canceled through `signal`.
 */
export async function reconcileRecoveredJob(
  deps: RecoveryDeps,
  jobId: string,
  refs: { from: EndpointRef; to: EndpointRef },
  signal: AbortSignal,
): Promise<ReconcileResult> {
  let from: TransferEndpoint | undefined;
  let to: TransferEndpoint | undefined;
  try {
    const job = loadRunnable(deps, jobId);
    const bind = bindFailure(job, refs, deps);
    if (bind) return { ok: false, failure: bind };

    const active = job.files.filter((file) => file.state !== "skipped" && file.state !== "canceled");
    const files = active.filter((file) => file.kind === "file");
    const dirs = active.filter((file) => file.kind === "dir").map((dir) => dir.relPath);
    for (const file of job.files) {
      if (file.finalPath && !isFinalPathFor(job.destDir, file.relPath, file.finalPath)) {
        return { ok: false, failure: { code: "invalidRecord", relPath: file.relPath } };
      }
      if (file.stagingPath && !isStagingPathFor(job.destDir, file.relPath, file.stagingPath)) {
        return { ok: false, failure: { code: "invalidRecord", relPath: file.relPath } };
      }
    }

    from = deps.openEndpoint(refs.from);
    to = deps.openEndpoint(refs.to);
    const filePaths = files.map((file) => file.relPath);
    await checkPaths(from, "source", job.sourceBase, filePaths, signal);
    // A recorded folder counts as a prefix of itself, so it is checked too.
    await checkPaths(to, "destination", job.destDir, [...dirs.map((dir) => `${dir}/.`), ...filePaths], signal);

    const reviewed: ReviewedFile[] = [];
    for (const file of files) {
      signal.throwIfAborted();
      reviewed.push(await reviewFile({ from, to, job, signal }, file));
    }
    const totals = { retainFiles: 0, retainBytes: 0, copyFiles: 0, copyBytes: 0, decideFiles: 0 };
    for (const file of reviewed) {
      if (file.status === "retain") {
        totals.retainFiles++;
        totals.retainBytes += file.source!.size;
      } else if (file.status === "copy") {
        totals.copyFiles++;
        totals.copyBytes += file.source!.size;
      } else totals.decideFiles++;
    }
    return {
      ok: true,
      review: {
        jobId: job.id,
        journalUpdatedAt: job.updatedAt,
        from: refs.from,
        to: refs.to,
        endpoints: { from: job.from, to: job.to },
        sourceBase: job.sourceBase,
        destDir: job.destDir,
        names: [...job.names],
        verification: job.options.verification,
        dirs,
        files: reviewed,
        staleStaging: job.files.flatMap((file) =>
          file.stagingPath ? [{ relPath: file.relPath, stagingPath: file.stagingPath }] : [],
        ),
        totals,
      },
    };
  } catch (err) {
    if (err instanceof RecoveryFailed) return { ok: false, failure: err.failure };
    throw err;
  } finally {
    from?.dispose();
    to?.dispose();
  }
}

/**
 * Turn a review and the user's decisions into the queue's recovery plan.
 * Every file that needs a decision must have an allowed one.
 */
export function approveRecovery(review: RecoveryReview, decisions: ReadonlyMap<string, RecoveryDecision>): RecoveredCopy {
  const reviewed = new Set(review.files.map((file) => file.relPath));
  for (const relPath of decisions.keys()) {
    const file = review.files.find((candidate) => candidate.relPath === relPath);
    if (!reviewed.has(relPath) || file?.status !== "decide") throw new Error(`No decision is needed for ${relPath}.`);
  }
  const files = review.files.map((file): RecoveredFile => {
    const base = { relPath: file.relPath, finalPath: file.finalPath, source: file.source, destination: file.destination };
    if (file.status === "retain") return { ...base, action: "retain" };
    if (file.status === "copy") return { ...base, action: "copy", destination: null };
    const decision = decisions.get(file.relPath);
    if (!decision || !file.allowed.includes(decision)) throw new Error(`Choose what to do with ${file.relPath}.`);
    if (decision === "skip") return { ...base, action: "skip" };
    // Recopy replaces the destination only while it is still what review saw.
    return { ...base, action: "copy" };
  });
  return {
    journalId: review.jobId,
    reviewedUpdatedAt: review.journalUpdatedAt,
    from: review.from,
    to: review.to,
    endpoints: review.endpoints,
    sourceBase: review.sourceBase,
    destDir: review.destDir,
    names: review.names,
    verification: review.verification,
    dirs: review.dirs,
    files,
    staleStaging: review.staleStaging,
  };
}

/**
 * Resume a reviewed job. The binding and record are checked again first; the
 * queue then claims the record, so a record changed since review is refused.
 */
export function resumeRecoveredJob(
  deps: RecoveryDeps & { queue: Pick<TransferQueue, "enqueueRecovered"> },
  review: RecoveryReview,
  decisions: ReadonlyMap<string, RecoveryDecision>,
): string {
  const copy = approveRecovery(review, decisions);
  let job: JournalJob;
  try {
    job = loadRunnable(deps, review.jobId);
  } catch (err) {
    if (err instanceof RecoveryFailed) throw new Error("This transfer can no longer be resumed. Review it again.");
    throw err;
  }
  if (job.updatedAt !== review.journalUpdatedAt)
    throw new Error("This transfer changed since it was reviewed. Review it again.");
  if (bindFailure(job, review, deps)) throw new Error("The connection for this transfer changed. Review it again.");
  return deps.queue.enqueueRecovered(copy);
}
