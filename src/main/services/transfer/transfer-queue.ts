import type {
  ConflictAction,
  ConflictPrompt,
  EndpointRef,
  TransferError,
  TransferItemSnapshot,
  TransferItemState,
  TransferJobSnapshot,
  TransferRequest,
  TransferSpeedPoint,
  TransferSpeedStats,
  TransferState,
  TransferVerificationMode,
  TransferVerificationProgress,
} from "@shared/transfer/transfer.types";
import { CopyRefusedError, FileCopy, SMALL_FILE_THRESHOLD, isChannelError, isStagingName } from "./file-copy";
import { type EndpointStat, type TransferEndpoint, joinPath, makeEndpoint, pathLibFor } from "./transfer-endpoint";
import type { JournalEndpoint, TransferNotRecoverableReason } from "@shared/transfer/transfer-recovery.types";
import {
  type JournalFileUpdate,
  type JournalManifestEntry,
  type TransferJournal,
  TransferJournalError,
} from "./transfer-journal";
import type { PlannedDirectory, PlannedFile } from "@shared/comparison/comparison-plan";
import { SPEED_GRAPH_MAX_POINTS, SPEED_STATS_WINDOW_MS, TERMINAL_TRANSFER_STATES } from "@shared/transfer/transfer.constants";
import { type SpeedSample, ZERO_SPEED_STATS, downsampleSpeedHistory, speedStatsFromSamples } from "./transfer-speed";
import { type TransferRateLimiter, transferRateLimiter } from "./transfer-rate-limiter";
import type { ComparisonObservation } from "@shared/comparison/comparison.types";
import type { SessionManager } from "../sftp/session-manager";
import type { SessionStatusEvent } from "@shared/sftp/sftp.types";
import { keepBothName } from "@shared/transfer/transfer.utils";
import { transferDirection } from "@shared/transfer/transfer.utils";

/**
 * Backstop for the stream path, mirroring the endpoint's META_TIMEOUT_MS.
 *
 * A channel can be dead while the session still reports "connected" — ssh2
 * never calls back on one, so `client.sftp()` and the pipeline both wait
 * forever and the job sits in "running" with a `.crane-part` on the server.
 * Nothing else catches that: keepalive (45s) only notices a dead *transport*.
 * Sitting above it keeps ordinary drops on the auto-pause path.
 */
const STALL_TIMEOUT_MS = 60_000;
const MAX_CHANNEL_RETRIES = 5;
const PROGRESS_TICK_MS = 100;
const SPEED_SAMPLE_MS = 1_000;
const SPEED_MIN_SAMPLE_MS = 100;
const TREE_OP_CONCURRENCY = 16;
const MAX_MULTIPLEXED_WORKERS = 24;
const SHUTDOWN_TIMEOUT_MS = 5_000;

async function runBounded<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  let index = 0;
  let firstError: unknown = null;
  let hasError = false;
  const worker = async (): Promise<void> => {
    while (!hasError) {
      const current = index++;
      if (current >= items.length) return;
      try {
        await fn(items[current]);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (hasError) throw firstError;
}

interface PlanItem {
  name: string;
  totalFiles: number;
  doneFiles: number;
  skippedFiles: number;
  failedFiles: number;
  skippedSymlinks: number;
  totalBytes: number;
  doneBytes: number;
  excludedBytes: number;
  runningFiles: number;
  queue: PlanFile[];
  userPaused: boolean;
  canceled: boolean;
  errors: string[];
  startedAt?: number;
  finishedAt?: number;
  samples: { t: number; bytes: number }[];
  speedSamples: SpeedSample[];
  speedHistory: TransferSpeedPoint[];
  speedStartedAt: number;
  speedStats: TransferSpeedStats;
  lastSpeedSampleAt: number;
}

interface PlanFile {
  relPath: string;
  item: PlanItem;
  size: number;
  mtimeMs: number;
  scanMtimeMs: number;
  mode: number;
  /** The copy to finalPath, from the first try until the file is in place. */
  copy?: FileCopy;
  completed?: boolean;
  canceled?: boolean;
  excluded?: boolean;
  failed?: boolean;
  /** Set for a prepared copy: what the comparison recorded for this file. */
  planned?: PlannedFile;
  /** Recovered copy: the destination path the journal recorded. */
  fixedFinalPath?: string;
  /** Recovered copy: kept after its content was verified during review. */
  retained?: boolean;
}

/**
 * An exact copy list worked out by the main process from a finished
 * comparison. The queue copies these files and folders and nothing else: it
 * never lists a folder, so files that appear later are not picked up.
 */
export interface PreparedCopy {
  from: EndpointRef;
  to: EndpointRef;
  sourceRoot: string;
  destRoot: string;
  /** Folders the files need, parent first, plus selected empty folders. */
  dirs: readonly PlannedDirectory[];
  files: readonly PlannedFile[];
}

/**
 * The journal operations the queue uses. TransferJournal in production; tests
 * inject one over a database that can fail.
 */
export type QueueJournal = Pick<
  TransferJournal,
  "createJob" | "recordManifest" | "updateFiles" | "setJobState" | "clearStaging" | "beginRecovery" | "ownsStaging" | "discard"
>;

/** The non-secret endpoint identities a journaled copy is recorded under. */
export interface JournaledEndpoints {
  from: JournalEndpoint;
  to: JournalEndpoint;
}

/**
 * One file of an approved recovery. The observations are what review read,
 * so the queue can stop the file when either side changed since then.
 * - retain: its content was verified equal; counted done, never copied.
 * - copy: copied from byte zero to finalPath. A null destination must still
 *   be absent at commit; a recorded one is replaced only while it is unchanged.
 * - skip: left alone and recorded as skipped.
 */
export interface RecoveredFile {
  relPath: string;
  action: "retain" | "copy" | "skip";
  finalPath: string;
  source: ComparisonObservation | null;
  destination: ComparisonObservation | null;
}

/** A reviewed and approved journal job, ready to resume on new sessions. */
export interface RecoveredCopy {
  journalId: string;
  /** The record's updated_at when it was reviewed; a later change rejects the resume. */
  reviewedUpdatedAt: number;
  from: EndpointRef;
  to: EndpointRef;
  /** The recorded identities; a live retry of this job is journaled under them. */
  endpoints: JournaledEndpoints;
  sourceBase: string;
  destDir: string;
  names: readonly string[];
  verification: TransferVerificationMode;
  dirs: readonly string[];
  files: readonly RecoveredFile[];
  /** Staging files an earlier run recorded; removed only after ownership and type checks. */
  staleStaging: readonly { relPath: string; stagingPath: string }[];
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash <= 0 ? "/" : path.slice(0, slash);
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** True when finalPath sits in the folder relPath maps to under destDir. */
export function isFinalPathFor(destDir: string, relPath: string, finalPath: string): boolean {
  const name = baseName(finalPath);
  return (
    parentOf(finalPath) === parentOf(joinPath(destDir, relPath)) && SAFE_SEGMENT.test(name) && name !== "." && name !== ".."
  );
}

/** True when stagingPath is a queue-made staging name in the folder relPath maps to. */
export function isStagingPathFor(destDir: string, relPath: string, stagingPath: string): boolean {
  return parentOf(stagingPath) === parentOf(joinPath(destDir, relPath)) && isStagingName(baseName(stagingPath));
}

/** Thrown when a prepared or recovered file no longer looks the way it was reviewed. */
class ComparisonChangedError extends CopyRefusedError {
  constructor(relPath: string, side: "source" | "destination", context: "comparison" | "review" = "comparison") {
    super(
      context === "comparison"
        ? `The ${side} of ${relPath} has changed since the comparison. Compare the folders again to decide.`
        : `The ${side} of ${relPath} has changed since this transfer was reviewed. Review it again to decide.`,
    );
    this.name = "ComparisonChangedError";
  }
}

function journalStopMessage(err: unknown): string {
  return `${(err as Error).message}. The transfer was stopped so nothing is written without a recovery record.`;
}

interface SpeedTracked {
  speedSamples: SpeedSample[];
  speedHistory: TransferSpeedPoint[];
  speedStartedAt: number;
  speedStats: TransferSpeedStats;
  lastSpeedSampleAt: number;
}

interface Conflict {
  relPath: string;
  destSize: number;
  destMtimeMs: number;
  action: ConflictAction | null;
}

interface InFlight {
  verification?: TransferVerificationProgress;
  relPath: string;
  item: PlanItem;
  controller: AbortController;
}

export interface QueueHooks {
  onUpdate(snapshot: TransferJobSnapshot): void;
  onConflict(prompt: ConflictPrompt): void;
  record?(job: TransferJobSnapshot, request: TransferRequest): void;
  /** A run ended and its cleanup finished; a retry of the same id may already be queued. */
  onSettled?(jobId: string): void;
}

export interface TransferQueueOptions {
  verification?: TransferVerificationMode;
  /** Abort a file transfer after this long without progress. */
  stallTimeoutMs?: number;
  /** Per-file retries after a dead channel. */
  maxChannelRetries?: number;
  /** Trailing window for the expanded row's recent speed stats. */
  speedStatsWindowMs?: number;
}

/** Seam for tests: swap in in-memory endpoints instead of disk/SFTP. */
export type EndpointFactory = (sessions: SessionManager, ref: TransferRequest["from"]) => TransferEndpoint;

const SAFE_SEGMENT = /^[^/\0\r\n]+$/;
const LIVE_RATE_WINDOW_MS = 3000;
const LIVE_RATE_SAMPLE_MS = 100;
const LIVE_RATE_MIN_SPAN_MS = 250;

class Job {
  startedAt = Date.now();
  finishedAt?: number;
  state: TransferState = "queued";
  autoPaused = false;
  userPaused = false;
  canceled = false;
  planDirs: string[] = [];
  planFiles: PlanFile[] = [];
  items: PlanItem[] = [];
  skippedSymlinks = 0;
  conflicts = new Map<string, Conflict>();
  previousCompleted = new Map<string, { size: number; scanMtimeMs: number }>();
  alreadyDone = new Set<string>();
  inFlight = new Map<string, InFlight>();
  doneFiles = 0;
  skippedFiles = 0;
  doneBytes = 0;
  totalBytes = 0;
  excludedBytes = 0;
  errors: TransferError[] = [];
  destNames = new Map<string, Set<string>>();
  samples: { t: number; bytes: number }[] = [];
  speedSamples: SpeedSample[] = [];
  speedHistory: TransferSpeedPoint[] = [];
  speedStartedAt = 0;
  speedStats: TransferSpeedStats = ZERO_SPEED_STATS;
  lastSpeedSampleAt = 0;
  lastEmit = 0;
  resumeWaiters: (() => void)[] = [];
  itemWaiters: (() => void)[] = [];
  conflictWaiter: (() => void) | null = null;
  settled: Promise<void> = Promise.resolve();
  pipeline = true;
  canMultiplex = false;
  streamConcurrency = 1;
  largeInFlight = 0;
  largeWaiters: (() => void)[] = [];
  from!: TransferEndpoint;
  to!: TransferEndpoint;
  /** Set when this job is journaled for recovery after a restart. */
  journalEndpoints?: JournaledEndpoints;
  /** The journal record this job owns; set once it is created or claimed. */
  journalId?: string;
  manifestRecorded = false;
  /** A required journal write failed: no further copy or commit may start. */
  journalFailed = false;
  /** The cancel record could not be saved, so staging files are kept for later cleanup. */
  keepStaging = false;
  /** Approved recovery of a journal job; never rescanned. */
  recovered?: RecoveredCopy;
  /** Why this job is not kept for the next launch, when recovery was wanted. */
  notRecoverable?: TransferNotRecoverableReason;
  /** Stopped by quit and saved for the next launch; not canceled by the user. */
  suspended = false;
  /** The agent that queued this job, shown in the panel; absent for the user's own. */
  startedBy?: string;
  /** Answer every file conflict this way instead of asking; set by agents. */
  conflictPolicy?: ConflictAction;

  constructor(
    public id: string,
    public request: TransferRequest,
    /** Fixed copy list from a comparison; retry reuses it and never rescans. */
    public prepared?: PreparedCopy,
  ) {}

  get label(): string {
    if (this.recovered) {
      const n = this.recovered.files.filter((file) => file.action !== "skip").length;
      return `${n} recovered file${n === 1 ? "" : "s"} → ${this.request.destDir}`;
    }
    if (this.prepared) {
      const n = this.prepared.files.length;
      return `${n} compared file${n === 1 ? "" : "s"} → ${this.request.destDir}`;
    }
    const n = this.request.names.length;
    return `${n} item${n === 1 ? "" : "s"} → ${this.request.destDir}`;
  }
}

function validRelPath(relPath: string): boolean {
  return relPath.split("/").every((seg) => SAFE_SEGMENT.test(seg) && seg !== "." && seg !== "..");
}

/** Why one of the names in relPath cannot be written by the copy's destination; null when all can. */
function destinationProblem(to: EndpointRef, relPath: string): string | null {
  const lib = pathLibFor(to);
  for (const name of relPath.split("/")) {
    const problem = lib.nameProblem(name);
    if (problem) return problem;
  }
  return null;
}

/** Refuse a fixed copy list with a name its destination cannot hold, before anything is queued. */
function checkDestinationNames(to: EndpointRef, relPaths: readonly string[]): void {
  for (const relPath of relPaths) {
    const problem = destinationProblem(to, relPath);
    if (problem) throw new Error(`${relPath}: ${problem}`);
  }
}

function topSegment(relPath: string): string {
  const slash = relPath.indexOf("/");
  return slash === -1 ? relPath : relPath.slice(0, slash);
}

/** What a stat describes; a mode without type bits (some servers) counts as a file. */
export function statKind(stat: EndpointStat): "file" | "dir" | "symlink" | "special" {
  const typeBits = stat.mode & 0o170000;
  return stat.isSymlink ? "symlink" : stat.isDir ? "dir" : typeBits !== 0 && typeBits !== 0o100000 ? "special" : "file";
}

interface CurrentVersion {
  kind: "file" | "dir" | "symlink" | "special";
  size: number;
  mtimeMs: number;
  mode: number;
  precisionMs: number;
}

/**
 * Read a path the way the comparison read it: the listing stat, or the
 * protocol's precise file version when the comparison used one.
 */
async function currentVersion(
  endpoint: TransferEndpoint,
  path: string,
  observed: ComparisonObservation | null,
): Promise<CurrentVersion | null> {
  const stat = await endpoint.statOrNull(path);
  if (!stat) return null;
  const kind = statKind(stat);
  const current: CurrentVersion = { kind, size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, precisionMs: 1 };
  if (kind === "file" && endpoint.fileVersion && observed && observed.timePrecisionMs <= 1000) {
    const version = await endpoint.fileVersion(path);
    current.size = version.size;
    current.mtimeMs = version.mtimeMs;
    current.precisionMs = 1000;
  }
  return current;
}

/** True when a regular file still matches what the comparison recorded, at the precision it was recorded. */
function matchesObservation(current: CurrentVersion | null, observed: ComparisonObservation): boolean {
  if (!current || current.kind !== "file" || current.size !== observed.size) return false;
  if (observed.mtimeMs === null) return true;
  if (!Number.isFinite(current.mtimeMs) || current.mtimeMs <= 0) return false;
  const precision = Math.max(observed.timePrecisionMs, current.precisionMs, 1);
  return Math.floor(current.mtimeMs / precision) === Math.floor(observed.mtimeMs / precision);
}

export class TransferQueue {
  private jobs = new Map<string, Job>();
  private order: string[] = [];
  private seq = 0;
  private activeSessions = new Set<string>();
  private slotWaiters: (() => void)[] = [];
  private unsettled = new Set<Promise<void>>();
  private ticker: NodeJS.Timeout | null = null;
  private shuttingDown = false;

  constructor(
    private sessions: SessionManager,
    private hooks: QueueHooks,
    private concurrency = 7,
    private endpointFactory: EndpointFactory = makeEndpoint,
    private getOptions: () => TransferQueueOptions = () => ({}),
    private limiter: TransferRateLimiter = transferRateLimiter,
    private journal: QueueJournal | null = null,
  ) {}

  private get stallTimeoutMs(): number {
    return this.getOptions().stallTimeoutMs ?? STALL_TIMEOUT_MS;
  }

  private get maxChannelRetries(): number {
    return this.getOptions().maxChannelRetries ?? MAX_CHANNEL_RETRIES;
  }

  private get speedStatsWindowMs(): number {
    return this.getOptions().speedStatsWindowMs ?? SPEED_STATS_WINDOW_MS;
  }

  private makeItem(name: string): PlanItem {
    return {
      name,
      totalFiles: 0,
      doneFiles: 0,
      skippedFiles: 0,
      failedFiles: 0,
      skippedSymlinks: 0,
      totalBytes: 0,
      doneBytes: 0,
      excludedBytes: 0,
      runningFiles: 0,
      queue: [],
      userPaused: false,
      canceled: false,
      errors: [],
      samples: [],
      speedSamples: [],
      speedHistory: [],
      speedStartedAt: 0,
      speedStats: ZERO_SPEED_STATS,
      lastSpeedSampleAt: 0,
    };
  }

  private settleItem(item: PlanItem): void {
    if (item.finishedAt) return;
    const processed = item.doneFiles + item.skippedFiles + item.failedFiles;
    if (item.totalFiles > 0 && processed >= item.totalFiles) item.finishedAt = Date.now();
  }

  private itemState(job: Job, item: PlanItem): TransferItemState {
    if (item.canceled) return "canceled";
    if (item.errors.length > 0 && (item.finishedAt || TERMINAL_TRANSFER_STATES.includes(job.state))) return "failed";
    if (item.totalFiles > 0 && item.doneFiles + item.skippedFiles >= item.totalFiles) {
      return item.doneFiles > 0 ? "completed" : "skipped";
    }
    if (item.totalFiles === 0 && item.skippedSymlinks > 0) return "skipped";
    if (item.totalFiles === 0 && TERMINAL_TRANSFER_STATES.includes(job.state)) return "completed";
    if (item.userPaused) return "paused";
    if (job.state === "canceled") return "canceled";
    if (job.state === "failed") return "failed";
    if (item.runningFiles > 0 || item.doneFiles > 0 || item.doneBytes > 0) return "running";
    return "pending";
  }

  private itemSnapshot(job: Job, item: PlanItem): TransferItemSnapshot {
    return {
      name: item.name,
      state: this.itemState(job, item),
      paused: item.userPaused && !item.canceled,
      totalFiles: item.totalFiles,
      doneFiles: item.doneFiles,
      skippedFiles: item.skippedFiles,
      skippedSymlinks: item.skippedSymlinks,
      totalBytes: item.canceled ? item.totalBytes : item.totalBytes - item.excludedBytes,
      doneBytes: item.doneBytes,
      bytesPerSec: this.bytesPerSecOfSamples(item.samples),
      speedStats: item.speedStats,
      speedHistory: item.speedHistory,
      verifyingFiles: [...job.inFlight.values()]
        .filter((flight) => flight.item === item && flight.verification)
        .map((flight) => ({ ...flight.verification! })),
      startedAt: item.startedAt,
      finishedAt: item.finishedAt ?? (TERMINAL_TRANSFER_STATES.includes(job.state) ? job.finishedAt : undefined),
      error: item.errors[0],
    };
  }

  private bytesPerSecOfSamples(samples: { t: number; bytes: number }[]): number {
    const now = Date.now();
    const windowStart = now - LIVE_RATE_WINDOW_MS;
    const recent = samples.filter((s) => s.t >= windowStart);
    if (recent.length < 2) return 0;
    const span = Math.max(LIVE_RATE_MIN_SPAN_MS, now - recent[0].t);
    return Math.max(0, ((recent[recent.length - 1].bytes - recent[0].bytes) / span) * 1000);
  }

  private keepRateThrough(job: Job, item: PlanItem, giveBack: () => void): void {
    const jobBefore = job.doneBytes;
    const itemBefore = item.doneBytes;
    giveBack();
    for (const sample of job.samples) sample.bytes -= jobBefore - job.doneBytes;
    for (const sample of item.samples) sample.bytes -= itemBefore - item.doneBytes;
  }

  private pushRateSample(samples: { t: number; bytes: number }[], now: number, bytes: number): void {
    const prev = samples[samples.length - 2];
    const last = samples[samples.length - 1];
    if (prev && last && now - prev.t < LIVE_RATE_SAMPLE_MS) {
      last.t = now;
      last.bytes = bytes;
    } else samples.push({ t: now, bytes });
    while (samples.length > 2 && samples[0].t < now - LIVE_RATE_WINDOW_MS) samples.shift();
  }

  snapshot(job: Job): TransferJobSnapshot {
    return {
      id: job.id,
      verification: job.request.verification,
      state: job.state,
      direction: transferDirection(job.request.from, job.request.to),
      autoPaused: job.autoPaused,
      label: job.label,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      to: job.request.to,
      destDir: job.request.destDir,
      totalFiles: job.planFiles.length,
      doneFiles: job.doneFiles,
      skippedFiles: job.skippedFiles,
      skippedSymlinks: job.skippedSymlinks,
      totalBytes: job.state === "canceled" ? job.totalBytes : job.totalBytes - job.excludedBytes,
      doneBytes: job.doneBytes,
      bytesPerSec: this.bytesPerSecOfSamples(job.samples),
      speedStats: job.speedStats,
      speedHistory: job.speedHistory,
      currentFiles: [...job.inFlight.keys()],
      verifyingFiles: [...job.inFlight.values()].flatMap((flight) => (flight.verification ? [{ ...flight.verification }] : [])),
      errors: job.errors.slice(0, 20),
      items: job.items.map((item) => this.itemSnapshot(job, item)),
      ...(job.prepared ? { fromComparison: true as const } : {}),
      ...(job.journalEndpoints
        ? { recovery: { kept: true as const } }
        : job.notRecoverable
          ? { recovery: { kept: false as const, reason: job.notRecoverable } }
          : {}),
      ...(job.suspended ? { suspended: true as const } : {}),
      ...(job.startedBy ? { startedBy: job.startedBy } : {}),
    };
  }

  snapshots(): TransferJobSnapshot[] {
    return this.order
      .map((id) => this.jobs.get(id))
      .filter((j): j is Job => !!j)
      .map((j) => this.snapshot(j));
  }

  private emit(job: Job, force = false): void {
    if (this.jobs.get(job.id) !== job) return;
    const now = Date.now();
    if (!force && now - job.lastEmit < 150) return;
    job.lastEmit = now;
    this.hooks.onUpdate(this.snapshot(job));
    if (job.state === "running") this.startProgressTicker();
    else this.maybeStopProgressTicker();
  }

  private startProgressTicker(): void {
    if (this.ticker) return;
    const tick = (): void => {
      const running = [...this.jobs.values()].filter((j) => j.state === "running");
      const now = Date.now();
      for (const job of running) {
        this.sampleSpeed(job, job.doneBytes, now);
        for (const item of job.items) {
          if (item.runningFiles > 0) this.sampleSpeed(item, item.doneBytes, now);
        }
        this.hooks.onUpdate(this.snapshot(job));
      }
      if (running.length === 0) this.maybeStopProgressTicker();
    };
    this.ticker = setInterval(tick, PROGRESS_TICK_MS);
    this.ticker.unref?.();
  }

  private maybeStopProgressTicker(): void {
    if (!this.ticker || [...this.jobs.values()].some((j) => j.state === "running")) return;
    clearInterval(this.ticker);
    this.ticker = null;
  }

  private sampleSpeed(target: SpeedTracked, doneBytes: number, now: number): void {
    if (target.lastSpeedSampleAt === 0) {
      target.lastSpeedSampleAt = now;
      if (target.speedStartedAt === 0) {
        target.speedStartedAt = now;
        target.speedHistory.push({ elapsedMs: 0, bytesPerSec: 0 });
      }
      target.speedSamples.push({ bytes: doneBytes, activeMs: 0 });
      return;
    }
    const activeMs = now - target.lastSpeedSampleAt;
    if (activeMs < SPEED_SAMPLE_MS) return;
    target.lastSpeedSampleAt = now;
    if (activeMs > SPEED_SAMPLE_MS * 2) {
      target.speedSamples.push({ bytes: doneBytes, activeMs: 0 });
      return;
    }
    const previous = target.speedSamples[target.speedSamples.length - 1];
    target.speedSamples.push({ bytes: doneBytes, activeMs });
    this.recordSpeedPoint(target, doneBytes - (previous?.bytes ?? doneBytes), activeMs, now);
    target.speedStats = speedStatsFromSamples(target.speedSamples, this.speedStatsWindowMs);
  }

  private flushSpeedSample(target: SpeedTracked, doneBytes: number, now = Date.now()): void {
    if (target.lastSpeedSampleAt === 0) return;
    const activeMs = now - target.lastSpeedSampleAt;
    target.lastSpeedSampleAt = now;
    if (activeMs < SPEED_MIN_SAMPLE_MS || activeMs > SPEED_SAMPLE_MS * 2) return;
    const previous = target.speedSamples[target.speedSamples.length - 1];
    target.speedSamples.push({ bytes: doneBytes, activeMs });
    this.recordSpeedPoint(target, doneBytes - (previous?.bytes ?? doneBytes), activeMs, now);
    target.speedStats = speedStatsFromSamples(target.speedSamples, this.speedStatsWindowMs);
  }

  private recordSpeedPoint(target: SpeedTracked, bytes: number, activeMs: number, now: number): void {
    if (activeMs <= 0) return;
    target.speedHistory.push({
      elapsedMs: Math.max(0, now - target.speedStartedAt),
      bytesPerSec: (Math.max(0, bytes) / activeMs) * 1000,
    });
    if (target.speedHistory.length > SPEED_GRAPH_MAX_POINTS * 2) {
      target.speedHistory = downsampleSpeedHistory(target.speedHistory, SPEED_GRAPH_MAX_POINTS);
    }
  }

  private flushItemSpeeds(job: Job, reset: boolean): void {
    for (const item of job.items) {
      if (item.lastSpeedSampleAt === 0) continue;
      this.flushSpeedSample(item, item.doneBytes);
      if (reset) item.lastSpeedSampleAt = 0;
    }
  }

  /** Refuse new work and retries once Close or Quit is confirmed. */
  beginShutdown(): void {
    this.shuttingDown = true;
  }

  /** Reopen the queue after a window close that settled without quitting. */
  endShutdown(): void {
    this.shuttingDown = false;
  }

  /**
   * Queue a copy. With `journal`, the job is recorded for recovery after a
   * restart, and every journal write it needs is required: a failed write
   * stops the job before its next copy or commit.
   */
  enqueue(
    request: TransferRequest,
    options: {
      journal?: JournaledEndpoints;
      notRecoverable?: TransferNotRecoverableReason;
      startedBy?: string;
      conflictPolicy?: ConflictAction;
    } = {},
  ): string {
    if (this.shuttingDown) throw new Error("Crane is closing; new transfers are not accepted");
    if (options.journal && !this.journal) throw new Error("Transfer recovery is not available");
    const job = new Job(`t${++this.seq}`, {
      ...request,
      sourceBase: pathLibFor(request.from).fromNative(request.sourceBase),
      destDir: pathLibFor(request.to).fromNative(request.destDir),
      verification: request.verification ?? this.getOptions().verification ?? "metadata",
    });
    if (options.journal) job.journalEndpoints = { ...options.journal };
    else if (options.notRecoverable) job.notRecoverable = options.notRecoverable;
    if (options.startedBy) job.startedBy = options.startedBy;
    if (options.conflictPolicy) job.conflictPolicy = options.conflictPolicy;
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    job.settled = this.run(job);
    this.track(job.settled);
    return job.id;
  }

  /**
   * Queue an exact copy list from a comparison. Only the main process builds
   * one; the renderer never supplies paths. Nothing is deleted, no folder is
   * listed, and every file is checked against the comparison before it starts
   * and again right before it replaces or creates the destination.
   */
  enqueuePrepared(copy: PreparedCopy): string {
    if (this.shuttingDown) throw new Error("Crane is closing; new transfers are not accepted");
    if (copy.files.length === 0 && !copy.dirs.some((dir) => dir.create)) throw new Error("Nothing was selected to copy.");
    const paths = [...copy.dirs.map((d) => d.relPath), ...copy.files.map((f) => f.relPath)];
    if (!paths.every(validRelPath)) throw new Error("The copy list has an invalid path.");
    checkDestinationNames(copy.to, paths);
    if (new Set(copy.files.map((f) => f.relPath)).size !== copy.files.length) throw new Error("The copy list repeats a file.");
    const names = [
      ...new Set([
        ...copy.dirs.filter((d) => d.create).map((d) => topSegment(d.relPath)),
        ...copy.files.map((f) => topSegment(f.relPath)),
      ]),
    ];
    const prepared: PreparedCopy = {
      ...copy,
      dirs: copy.dirs.map((dir) => ({ ...dir })),
      files: copy.files.map((file) => ({ ...file })),
    };
    const job = new Job(
      `t${++this.seq}`,
      {
        from: copy.from,
        to: copy.to,
        sourceBase: copy.sourceRoot,
        destDir: copy.destRoot,
        names,
        verification: this.getOptions().verification ?? "metadata",
      },
      prepared,
    );
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    job.settled = this.run(job);
    this.track(job.settled);
    return job.id;
  }

  /**
   * Resume an approved recovery on new sessions. The job claims its journal
   * record first, so a stale review or a second resume cannot run it; it then
   * removes the earlier run's recorded staging files, records the decisions,
   * and copies only the approved remaining files, each from byte zero.
   */
  enqueueRecovered(copy: RecoveredCopy): string {
    if (this.shuttingDown) throw new Error("Crane is closing; new transfers are not accepted");
    if (!this.journal) throw new Error("Transfer recovery is not available");
    const paths = [...copy.dirs, ...copy.files.map((file) => file.relPath)];
    if (!paths.every(validRelPath)) throw new Error("The recovered copy list has an invalid path.");
    checkDestinationNames(copy.to, [...paths, ...copy.files.map((file) => baseName(file.finalPath))]);
    if (new Set(copy.files.map((file) => file.relPath)).size !== copy.files.length) {
      throw new Error("The recovered copy list repeats a file.");
    }
    for (const file of copy.files) {
      if (!isFinalPathFor(copy.destDir, file.relPath, file.finalPath)) {
        throw new Error(`The recovered destination of ${file.relPath} is outside its folder.`);
      }
      if (file.action !== "skip" && !file.source) throw new Error(`No reviewed source for ${file.relPath}.`);
      if (file.action === "retain" && !file.destination) throw new Error(`No reviewed destination for ${file.relPath}.`);
    }
    for (const stale of copy.staleStaging) {
      if (!isStagingPathFor(copy.destDir, stale.relPath, stale.stagingPath)) {
        throw new Error(`The recorded partial file of ${stale.relPath} is not a Crane staging file.`);
      }
    }
    const recovered: RecoveredCopy = {
      ...copy,
      endpoints: { ...copy.endpoints },
      names: [...copy.names],
      dirs: [...copy.dirs],
      files: copy.files.map((file) => ({ ...file })),
      staleStaging: copy.staleStaging.map((stale) => ({ ...stale })),
    };
    const job = new Job(`t${++this.seq}`, {
      from: copy.from,
      to: copy.to,
      sourceBase: copy.sourceBase,
      destDir: copy.destDir,
      names: [...copy.names],
      verification: copy.verification,
    });
    job.recovered = recovered;
    job.journalEndpoints = { ...copy.endpoints };
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    job.settled = this.run(job);
    this.track(job.settled);
    return job.id;
  }

  private track(settled: Promise<void>): void {
    this.unsettled.add(settled);
    const done = (): void => void this.unsettled.delete(settled);
    void settled.then(done, done);
  }

  private async acquireJobSlot(job: Job): Promise<() => void> {
    const ids = [...new Set([job.request.from, job.request.to].flatMap((ref) => (ref.kind === "sftp" ? [ref.sessionId] : [])))];
    while (!job.canceled && ids.some((id) => this.activeSessions.has(id))) {
      this.emit(job, true);
      await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
    }
    if (job.canceled) return () => {};
    for (const id of ids) this.activeSessions.add(id);
    return () => {
      for (const id of ids) this.activeSessions.delete(id);
      for (const wake of this.slotWaiters.splice(0)) wake();
    };
  }

  private async run(job: Job): Promise<void> {
    const release = await this.acquireJobSlot(job);
    try {
      if (job.canceled) return;
      job.from = this.endpointFactory(this.sessions, job.request.from);
      job.to = this.endpointFactory(this.sessions, job.request.to);
      job.state = "enumerating";
      this.emit(job, true);
      if (job.recovered) {
        await this.startRecovered(job, job.recovered);
        if (job.canceled) return;
      } else {
        if (job.journalEndpoints) {
          // Recorded before the source is listed, so a crash while listing
          // leaves a record that can only be scanned again, never run.
          const endpoints = job.journalEndpoints;
          const journal = this.journal!;
          job.journalId = this.journalWrite(job, () =>
            journal.createJob({
              from: endpoints.from,
              to: endpoints.to,
              sourceBase: job.request.sourceBase,
              destDir: job.request.destDir,
              names: job.request.names,
              options: { verification: job.request.verification ?? "metadata" },
            }),
          );
        }
        if (job.prepared) this.planPrepared(job, job.prepared);
        else await this.enumerate(job);
        if (job.canceled) return;
        // The full list is saved before anything is written, including the
        // destination folder that detectConflicts creates.
        this.recordManifest(job);
        if (job.prepared) await this.checkPreviouslyCopied(job);
        else await this.detectConflicts(job);
        if (job.canceled) return;
        if ([...job.conflicts.values()].some((c) => c.action === null)) {
          job.state = "waiting";
          this.emit(job, true);
          await this.promptConflicts(job);
          if (job.canceled) return;
        }
        this.recordPlanDecisions(job);
      }
      job.state = job.autoPaused ? "paused" : "running";
      this.emit(job, true);
      await this.execute(job);
      if (!job.canceled) {
        job.state =
          job.errors.length > 0
            ? "failed"
            : job.items.length > 0 && job.items.every((item) => item.canceled)
              ? "canceled"
              : "completed";
      }
    } catch (err) {
      if (!job.canceled) {
        // A journal failure already reported itself when it stopped the job.
        if (!(err instanceof TransferJournalError && job.journalFailed)) {
          job.errors.push({ relPath: "", message: (err as Error).message });
        }
        job.state = "failed";
      }
    } finally {
      const removed: { relPath: string; stagingPath: string }[] = [];
      // A suspended job's streams have settled by now. Its record is saved as
      // suspended before any partial file is touched, so a quit that times out
      // during cleanup still leaves a job to review; the staging paths it
      // keeps are removed by review or by Discard.
      if (job.suspended) this.saveSuspended(job);
      // A cancel whose record failed keeps its staging files: without the
      // record a crash could resume the job, and the paths are its cleanup list.
      if (job.to && !job.keepStaging) {
        const staged = job.planFiles.filter((file) => file.copy);
        const results = await Promise.allSettled(staged.map((file) => file.copy!.removeStaging()));
        results.forEach((result, index) => {
          const { relPath, copy } = staged[index];
          if (result.status === "fulfilled" && copy!.stagingRecorded) {
            removed.push({ relPath, stagingPath: copy!.stagingPath });
          }
        });
      }
      this.finishJournal(job, removed);
      job.from?.dispose();
      job.to?.dispose();
      release();
      if (TERMINAL_TRANSFER_STATES.includes(job.state) && !job.finishedAt) job.finishedAt = Date.now();
      this.flushSpeedSample(job, job.doneBytes);
      this.flushItemSpeeds(job, false);
      this.emit(job, true);
      // A suspended job is not over; its recovered run records the outcome.
      if (TERMINAL_TRANSFER_STATES.includes(job.state) && !job.suspended) this.hooks.record?.(this.snapshot(job), job.request);
      this.hooks.onSettled?.(job.id);
    }
  }

  /** Best effort: the record is already resumable as active if this fails. */
  private saveSuspended(job: Job): void {
    if (!job.journalId || !this.journal) return;
    try {
      this.journal.setJobState(job.journalId, "suspended");
    } catch {
      // An active record is listed after a restart just the same.
    }
  }

  /**
   * Run a required journal write. A failure stops the job before its next
   * copy or commit and shows one error; once stopped, no later write runs.
   */
  private journalWrite<T>(job: Job, fn: () => T): T {
    if (job.journalFailed) throw new TransferJournalError("The transfer recovery record could not be saved");
    try {
      return fn();
    } catch (err) {
      this.failJournal(job, err);
      throw err;
    }
  }

  private failJournal(job: Job, err: unknown): void {
    if (job.journalFailed) return;
    job.journalFailed = true;
    job.errors.push({ relPath: "", message: journalStopMessage(err) });
    for (const item of job.items) item.queue = [];
    this.abortInFlight(job);
    job.conflictWaiter?.();
    job.conflictWaiter = null;
    for (const wake of job.resumeWaiters.splice(0)) wake();
    this.wakeItemWaiters(job);
    this.emit(job, true);
  }

  /** Save the complete list in one transaction, before anything is written. */
  private recordManifest(job: Job): void {
    const journalId = job.journalId;
    if (!journalId) return;
    const itemCanceled = new Map(job.items.map((item) => [item.name, item.canceled]));
    const entries: JournalManifestEntry[] = [
      ...job.planDirs.map((relPath): JournalManifestEntry => ({
        relPath,
        kind: "dir",
        state: itemCanceled.get(topSegment(relPath)) ? "canceled" : "pending",
      })),
      ...job.planFiles.map((file): JournalManifestEntry => ({
        relPath: file.relPath,
        kind: "file",
        size: file.size,
        mtimeMs: Math.max(0, Math.trunc(file.scanMtimeMs)),
        state: file.canceled || file.item.canceled ? "canceled" : "pending",
      })),
    ];
    this.journalWrite(job, () => this.journal!.recordManifest(journalId, entries));
    job.manifestRecorded = true;
  }

  /**
   * Record, in one batch, the files settled before copying starts: conflicts
   * the user skipped, and files a live retry kept. A kept file is recorded as
   * completed only so a restart checks its content; the live heuristic that
   * kept it is never recovery evidence.
   */
  private recordPlanDecisions(job: Job): void {
    const journalId = job.journalId;
    if (!journalId) return;
    const updates: { relPath: string; update: JournalFileUpdate }[] = [];
    for (const file of job.planFiles) {
      if (file.canceled || file.item.canceled) continue;
      if (job.alreadyDone.has(file.relPath)) {
        updates.push({
          relPath: file.relPath,
          update: { state: "completed", finalPath: joinPath(job.request.destDir, file.relPath) },
        });
      } else if (job.conflicts.get(file.relPath)?.action === "skip") {
        updates.push({ relPath: file.relPath, update: { state: "skipped" } });
      }
    }
    this.journalWrite(job, () => this.journal!.updateFiles(journalId, updates));
  }

  /** Claim the record, remove the earlier run's partial files, and check retained files again. */
  private async startRecovered(job: Job, copy: RecoveredCopy): Promise<void> {
    const journal = this.journal!;
    // Throws for a stale review or a second resume; the record stays unclaimed.
    journal.beginRecovery(copy.journalId, copy.reviewedUpdatedAt);
    job.journalId = copy.journalId;
    job.manifestRecorded = true;
    this.planRecovered(job, copy);
    const removed: { relPath: string; stagingPath: string }[] = [];
    for (const stale of copy.staleStaging) {
      if (job.canceled) return;
      // Only a path this job still records, and only while it is a plain file.
      if (!journal.ownsStaging(copy.journalId, stale.relPath, stale.stagingPath)) continue;
      const stat = await this.operation(job, () => job.to.statOrNull(stale.stagingPath));
      if (stat && statKind(stat) === "file") {
        try {
          await this.operation(job, () => job.to.removeFile(stale.stagingPath));
        } catch (err) {
          throw new Error(`Could not remove the earlier partial file of ${stale.relPath}: ${(err as Error).message}`);
        }
      }
      if (!stat || statKind(stat) === "file") removed.push(stale);
    }
    if (job.canceled) return;
    this.journalWrite(job, () => journal.clearStaging(copy.journalId, removed));
    const decisions = copy.files
      .filter((file) => file.action !== "retain")
      .map((file) => ({
        relPath: file.relPath,
        update:
          file.action === "skip"
            ? ({ state: "skipped" } as const)
            : ({ state: "pending", finalPath: file.finalPath, stagingPath: null, expectedDigest: null } as const),
      }));
    this.journalWrite(job, () => journal.updateFiles(copy.journalId, decisions));
    await this.checkRetained(job);
  }

  /** Build the plan from the approved list: no folder is listed and skipped files are left out. */
  private planRecovered(job: Job, copy: RecoveredCopy): void {
    job.planDirs = [...copy.dirs];
    const items = new Map<string, PlanItem>();
    for (const name of job.request.names) {
      const item = this.makeItem(name);
      items.set(name, item);
      job.items.push(item);
    }
    for (const file of copy.files) {
      if (file.action === "skip") continue;
      const source = file.source!;
      const item = items.get(topSegment(file.relPath));
      if (!item) throw new Error(`The recovered copy list has a file outside the selection: ${file.relPath}`);
      job.planFiles.push({
        relPath: file.relPath,
        item,
        size: source.size,
        mtimeMs: source.mtimeMs ?? 0,
        scanMtimeMs: source.mtimeMs ?? 0,
        mode: 0o644,
        planned: {
          relPath: file.relPath,
          action: file.destination ? "replace" : "create",
          source,
          destination: file.destination,
        },
        fixedFinalPath: file.finalPath,
        retained: file.action === "retain",
      });
      job.totalBytes += source.size;
      item.totalFiles++;
      item.totalBytes += source.size;
    }
    this.emit(job);
  }

  /**
   * Count a retained file done once, only while both sides still match what
   * review verified. A changed file stops for renewed review instead.
   */
  private async checkRetained(job: Job): Promise<void> {
    const kept: { relPath: string; update: JournalFileUpdate }[] = [];
    for (const file of job.planFiles) {
      if (job.canceled) return;
      if (!file.retained || file.item.canceled) continue;
      const planned = file.planned!;
      const finalPath = file.fixedFinalPath!;
      const source = await this.operation(job, () =>
        currentVersion(job.from, joinPath(job.request.sourceBase, file.relPath), planned.source),
      );
      const sourceSame = matchesObservation(source, planned.source);
      const destination = sourceSame
        ? await this.operation(job, () => currentVersion(job.to, finalPath, planned.destination))
        : null;
      if (sourceSame && planned.destination && matchesObservation(destination, planned.destination)) {
        job.alreadyDone.add(file.relPath);
        file.completed = true;
        job.doneFiles++;
        job.doneBytes += file.size;
        file.item.doneFiles++;
        file.item.doneBytes += file.size;
        kept.push({ relPath: file.relPath, update: { state: "completed", finalPath, stagingPath: null } });
      } else {
        const message = new ComparisonChangedError(file.relPath, sourceSame ? "destination" : "source", "review").message;
        job.errors.push({ relPath: file.relPath, message });
        file.item.errors.push(message);
        file.item.failedFiles++;
        file.failed = true;
        this.excludeFileBytes(job, file);
      }
      this.settleItem(file.item);
    }
    const journalId = job.journalId!;
    this.journalWrite(job, () => this.journal!.updateFiles(journalId, kept));
    this.emit(job);
  }

  /**
   * Final record of a journaled job. Best effort: the job has ended and these
   * writes only tidy the record. A failed job stays resumable as suspended; a
   * finished or canceled one is removed unless it still owns staging files.
   */
  private finishJournal(job: Job, removed: readonly { relPath: string; stagingPath: string }[]): void {
    const journalId = job.journalId;
    if (!journalId || !this.journal) return;
    const journal = this.journal;
    const attempt = (fn: () => unknown): boolean => {
      try {
        fn();
        return true;
      } catch {
        return false;
      }
    };
    if (job.keepStaging) return;
    attempt(() => journal.clearStaging(journalId, removed));
    if (job.suspended) return;
    if (job.state === "completed") {
      if (attempt(() => journal.setJobState(journalId, "completed"))) attempt(() => journal.discard(journalId));
    } else if (job.state === "canceled") {
      // A job canceled item by item has no tombstone yet.
      if (job.canceled || attempt(() => journal.setJobState(journalId, "canceled"))) attempt(() => journal.discard(journalId));
    } else if (job.state === "failed") {
      attempt(() => journal.setJobState(journalId, "suspended"));
    }
  }

  private async ready(job: Job): Promise<void> {
    while (!job.canceled) {
      if (job.journalFailed) throw new Error("Transfer stopped");
      if (this.sessionDown(job)) this.setAutoPaused(job, true);
      if (!job.userPaused && !job.autoPaused) return;
      await new Promise<void>((resolve) => job.resumeWaiters.push(resolve));
    }
    throw new Error("Transfer canceled");
  }

  private async operation<T>(job: Job, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.ready(job);
      try {
        return await fn();
      } catch (err) {
        if (job.canceled) throw err;
        if (this.sessionDown(job)) {
          this.setAutoPaused(job, true);
          continue;
        }
        if (!isChannelError(err) || attempt >= this.maxChannelRetries) throw err;
        await new Promise((resolve) => setTimeout(resolve, Math.min(250 * 2 ** attempt, 4000)));
      }
    }
  }

  private treeConcurrency(job: Job, side: "from" | "to"): number {
    const ref = side === "from" ? job.request.from : job.request.to;
    const endpoint = side === "from" ? job.from : job.to;
    if (endpoint.supportsMultiplexing || ref.kind === "local") return TREE_OP_CONCURRENCY;
    return 1;
  }

  private async enumerate(job: Job): Promise<void> {
    const { from, to, sourceBase, names } = job.request;
    const sourceLib = pathLibFor(from);
    const uniqueNames = [...new Set(names)];
    const topItems: { item: PlanItem; name: string }[] = [];
    for (const name of uniqueNames) {
      if (job.canceled) return;
      if (!sourceLib.isChildName(name)) throw new Error("Invalid source name");
      const item = this.makeItem(name);
      job.items.push(item);
      topItems.push({ item, name });
    }

    const limit = this.treeConcurrency(job, "from");
    const dirQueue: { item: PlanItem; relPath: string }[] = [];
    const recordEntry = (item: PlanItem, relPath: string, stat: EndpointStat): void => {
      if (stat.isSymlink) {
        job.skippedSymlinks++;
        item.skippedSymlinks++;
        return;
      }
      // A server may hold names this computer cannot, and some of them would be
      // read as a path out of the destination folder. A folder's contents go with it.
      const problem = destinationProblem(to, baseName(relPath));
      if (problem) {
        job.errors.push({ relPath, message: problem });
        item.errors.push(problem);
        return;
      }
      if (stat.isDir) {
        job.planDirs.push(relPath);
        dirQueue.push({ item, relPath });
        return;
      }
      job.planFiles.push({
        relPath,
        item,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        scanMtimeMs: stat.mtimeMs,
        mode: stat.mode,
      });
      job.totalBytes += stat.size;
      item.totalFiles++;
      item.totalBytes += stat.size;
      this.emit(job);
    };

    await runBounded(topItems, limit, async ({ item, name }) => {
      if (job.canceled || item.canceled) return;
      const abs = joinPath(sourceBase, name);
      await this.ready(job);
      const stat = await this.operation(job, () => job.from.statOrNull(abs));
      if (job.canceled || item.canceled) return;
      if (!stat) throw new Error(`Source disappeared: ${name}`);
      recordEntry(item, name, stat);
    });
    if (job.canceled || dirQueue.length === 0) return;

    let active = 0;
    let hasError = false;
    let firstError: unknown = null;
    const idleWaiters: (() => void)[] = [];
    const wakeIdle = (): void => {
      while (idleWaiters.length > 0 && dirQueue.length > 0) {
        idleWaiters.shift()!();
      }
    };
    const wakeAll = (): void => {
      for (const wake of idleWaiters.splice(0)) wake();
    };

    const worker = async (): Promise<void> => {
      for (;;) {
        if (hasError || job.canceled) return;
        const next = dirQueue.shift();
        if (!next) {
          if (active === 0) {
            wakeAll();
            return;
          }
          await new Promise<void>((resolve) => idleWaiters.push(resolve));
          continue;
        }
        if (next.item.canceled) continue;
        active++;
        try {
          await this.ready(job);
          if (job.canceled || next.item.canceled) continue;
          const abs = joinPath(sourceBase, next.relPath);
          const children = await this.operation(job, () => job.from.listEntries(abs));
          if (job.canceled || next.item.canceled) continue;
          for (const child of children) {
            if (!sourceLib.isChildName(child.name)) {
              throw new Error(`Invalid directory entry: ${child.name}`);
            }
            recordEntry(next.item, `${next.relPath}/${child.name}`, child.stat);
          }
          wakeIdle();
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
          wakeAll();
          return;
        } finally {
          active--;
          if (active === 0 && dirQueue.length === 0) wakeAll();
        }
      }
    };

    await Promise.all(Array.from({ length: limit }, () => worker()));
    if (hasError) throw firstError;
  }

  /** Build the plan straight from the approved list: no folder is listed. */
  private planPrepared(job: Job, prepared: PreparedCopy): void {
    job.planDirs = prepared.dirs.map((dir) => dir.relPath);
    const items = new Map<string, PlanItem>();
    for (const name of job.request.names) {
      const item = this.makeItem(name);
      items.set(name, item);
      job.items.push(item);
    }
    for (const planned of prepared.files) {
      const item = items.get(topSegment(planned.relPath))!;
      job.planFiles.push({
        relPath: planned.relPath,
        item,
        size: planned.source.size,
        mtimeMs: planned.source.mtimeMs ?? 0,
        scanMtimeMs: planned.source.mtimeMs ?? 0,
        mode: 0o644,
        planned,
      });
      job.totalBytes += planned.source.size;
      item.totalFiles++;
      item.totalBytes += planned.source.size;
    }
    this.emit(job);
  }

  /** On retry, keep files the earlier attempt already committed instead of copying them again. */
  private async checkPreviouslyCopied(job: Job): Promise<void> {
    for (const file of job.planFiles) {
      if (job.canceled) return;
      const previous = job.previousCompleted.get(file.relPath);
      if (!previous || previous.size !== file.size) continue;
      const finalPath = joinPath(job.request.destDir, file.relPath);
      const st = await this.operation(job, () => job.to.statOrNull(finalPath));
      if (!st || st.isDir || st.isSymlink || st.size !== file.size) continue;
      job.alreadyDone.add(file.relPath);
      file.completed = true;
      job.doneFiles++;
      job.doneBytes += file.size;
      file.item.doneFiles++;
      file.item.doneBytes += file.size;
      this.settleItem(file.item);
    }
  }

  /**
   * Stop a prepared file whose source or destination no longer matches the
   * comparison. At the start, returns the reading later source checks compare
   * exactly against.
   */
  private async checkPrepared(
    job: Job,
    file: PlanFile,
    finalPath: string,
    phase: "start" | "commit",
  ): Promise<{ mode: number; mtimeMs: number } | null> {
    const planned = file.planned!;
    const context = job.recovered ? "review" : "comparison";
    let source: CurrentVersion | null = null;
    if (phase === "start") {
      source = await currentVersion(job.from, joinPath(job.request.sourceBase, file.relPath), planned.source);
      if (!matchesObservation(source, planned.source)) throw new ComparisonChangedError(file.relPath, "source", context);
    }
    const destination = await currentVersion(job.to, finalPath, planned.destination);
    const unchanged = planned.destination ? matchesObservation(destination, planned.destination) : destination === null;
    if (!unchanged) throw new ComparisonChangedError(file.relPath, "destination", context);
    return source;
  }

  private async detectConflicts(job: Job): Promise<void> {
    await this.operation(job, () => job.to.mkdirp(job.request.destDir));
    const listings = new Map<string, Map<string, EndpointStat>>();
    const list = async (dir: string): Promise<Map<string, EndpointStat>> =>
      new Map((await this.operation(job, () => job.to.listEntries(dir))).map((entry) => [entry.name, entry.stat]));
    listings.set(job.request.destDir, await list(job.request.destDir));
    const byDepth = new Map<number, string[]>();
    for (const rel of job.planDirs) {
      const depth = rel.split("/").length;
      const group = byDepth.get(depth);
      if (group) group.push(rel);
      else byDepth.set(depth, [rel]);
    }
    const depths = [...byDepth.keys()].sort((a, b) => a - b);
    const listLimit = this.treeConcurrency(job, "to");
    for (const depth of depths) {
      if (job.canceled) return;
      const toList: string[] = [];
      for (const rel of byDepth.get(depth)!) {
        const dir = joinPath(job.request.destDir, rel);
        const slash = rel.lastIndexOf("/");
        const parent = slash < 0 ? job.request.destDir : joinPath(job.request.destDir, rel.slice(0, slash));
        const existing = listings.get(parent)?.get(rel.slice(slash + 1));
        if (existing && (!existing.isDir || existing.isSymlink)) throw new Error(`Destination is not a regular folder: ${rel}`);
        if (existing) toList.push(dir);
        else listings.set(dir, new Map());
      }
      await runBounded(toList, listLimit, async (dir) => {
        if (job.canceled) return;
        listings.set(dir, await list(dir));
      });
    }
    job.destNames = new Map([...listings].map(([dir, entries]) => [dir, new Set(entries.keys())]));
    for (const file of job.planFiles) {
      if (job.canceled) return;
      if (file.canceled || file.item.canceled) continue;
      const slash = file.relPath.lastIndexOf("/");
      const dir = slash === -1 ? job.request.destDir : joinPath(job.request.destDir, file.relPath.slice(0, slash));
      const name = file.relPath.slice(slash + 1);
      const st = listings.get(dir)?.get(name);
      const previous = job.previousCompleted.get(file.relPath);
      if (
        previous &&
        previous.size === file.size &&
        previous.scanMtimeMs === file.scanMtimeMs &&
        st &&
        !st.isDir &&
        !st.isSymlink &&
        st.size === file.size
      ) {
        job.alreadyDone.add(file.relPath);
        file.completed = true;
        job.doneFiles++;
        job.doneBytes += file.size;
        file.item.doneFiles++;
        file.item.doneBytes += file.size;
        this.settleItem(file.item);
        continue;
      }
      if (!st) continue;
      if (st.isDir) {
        const message = "A folder with this name exists";
        job.errors.push({ relPath: file.relPath, message });
        file.item.errors.push(message);
      }
      job.conflicts.set(file.relPath, {
        relPath: file.relPath,
        destSize: st.size,
        destMtimeMs: st.mtimeMs,
        action: st.isDir ? "skip" : (job.conflictPolicy ?? null),
      });
    }
    for (const file of job.planFiles) {
      if (job.canceled) return;
      if (file.canceled || file.item.canceled) continue;
      const slash = file.relPath.lastIndexOf("/");
      const dir = slash < 0 ? job.request.destDir : joinPath(job.request.destDir, file.relPath.slice(0, slash));
      const names = job.destNames.get(dir) ?? new Set<string>();
      names.add(file.relPath.slice(slash + 1));
      job.destNames.set(dir, names);
    }
  }

  private async promptConflicts(job: Job): Promise<void> {
    for (;;) {
      if (job.canceled || job.journalFailed) return;
      const next = [...job.conflicts.values()].find((c) => c.action === null);
      if (!next) return;
      const remaining = [...job.conflicts.values()].filter((c) => c.action === null).length;
      const file = job.planFiles.find((f) => f.relPath === next.relPath);
      const answered = new Promise<void>((resolve) => {
        job.conflictWaiter = resolve;
      });
      this.hooks.onConflict({
        jobId: job.id,
        relPath: next.relPath,
        source: { size: file?.size ?? 0, mtimeMs: file?.mtimeMs ?? 0 },
        dest: { size: next.destSize, mtimeMs: next.destMtimeMs },
        remaining,
      });
      await answered;
    }
  }

  resolveConflict(jobId: string, action: ConflictAction, applyToAll: boolean): void {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const undecided = [...job.conflicts.values()].filter((c) => c.action === null);
    if (undecided.length === 0) return;
    undecided[0].action = action;
    if (applyToAll) {
      for (const c of undecided.slice(1)) c.action = action;
    }
    job.conflictWaiter?.();
    job.conflictWaiter = null;
  }

  private async execute(job: Job): Promise<void> {
    if (job.recovered) {
      // A recovered job never creates its root: a missing root may be an unmounted volume.
      const root = await this.operation(job, () => job.to.statOrNull(job.request.destDir));
      if (!root || !root.isDir || root.isSymlink) {
        throw new Error("The destination folder is no longer available. Review the transfer again to decide.");
      }
    } else await this.operation(job, () => job.to.mkdirp(job.request.destDir));

    const byDepth = new Map<number, string[]>();
    for (const dir of job.planDirs) {
      const depth = dir.split("/").length;
      const group = byDepth.get(depth);
      if (group) group.push(dir);
      else byDepth.set(depth, [dir]);
    }
    const depths = [...byDepth.keys()].sort((a, b) => a - b);
    const mkdirLimit = this.treeConcurrency(job, "to");
    for (const depth of depths) {
      if (job.canceled || job.journalFailed) return;
      await runBounded(byDepth.get(depth)!, mkdirLimit, async (dir) => {
        if (job.canceled || job.journalFailed) return;
        const path = joinPath(job.request.destDir, dir);
        await this.operation(job, () => job.to.mkdirp(path));
        if (job.prepared || job.recovered) {
          // A folder replaced by a link since it was reviewed would send writes elsewhere.
          const st = await this.operation(job, () => job.to.statOrNull(path));
          if (!st || !st.isDir || st.isSymlink) {
            throw new Error(
              job.prepared
                ? `The destination folder ${dir} has changed since the comparison. Compare the folders again to decide.`
                : `The destination folder ${dir} has changed since this transfer was reviewed. Review it again to decide.`,
            );
          }
        }
      });
    }
    if (job.canceled || job.journalFailed) return;

    for (const file of job.planFiles) {
      if (job.alreadyDone.has(file.relPath) || file.canceled || file.item.canceled || file.failed) continue;
      file.item.queue.push(file);
    }
    const queued = job.items.reduce((total, item) => total + item.queue.length, 0);
    const refs = [job.request.from, job.request.to].filter((ref) => ref.kind === "sftp");
    const sameSession = refs.length === 2 && refs[0].sessionId === refs[1].sessionId;
    job.pipeline = !sameSession;
    let limit = Math.max(1, Math.floor(this.concurrency));
    for (const ref of refs) {
      const configured = this.sessions.transferConcurrency(ref.sessionId);
      limit = Math.min(limit, sameSession ? Math.floor((configured + 1) / 2) : configured);
    }
    job.streamConcurrency = limit;
    job.canMultiplex =
      !sameSession &&
      limit > 1 &&
      (job.request.from.kind === "local" || job.from.supportsMultiplexing === true) &&
      (job.request.to.kind === "local" || job.to.supportsMultiplexing === true);
    const workerLimit = job.canMultiplex ? Math.min(limit * 4, MAX_MULTIPLEXED_WORKERS) : limit;
    const workers = Array.from({ length: Math.min(workerLimit, queued || 1) }, () => this.worker(job));
    await Promise.all(workers);
  }

  private async acquireLargeSlot(job: Job): Promise<void> {
    while (!job.canceled && !job.journalFailed && job.largeInFlight >= job.streamConcurrency) {
      await new Promise<void>((resolve) => job.largeWaiters.push(resolve));
    }
    job.largeInFlight++;
  }

  private releaseLargeSlot(job: Job): void {
    job.largeInFlight = Math.max(0, job.largeInFlight - 1);
    const next = job.largeWaiters.shift();
    if (next) next();
  }

  private async worker(job: Job): Promise<void> {
    let inflight: Promise<void> | null = null;
    for (;;) {
      if (job.canceled) break;
      try {
        await this.ready(job);
      } catch {
        break;
      }
      const file = this.nextFile(job);
      if (!file) {
        if (!inflight) {
          if (this.hasQueuedFiles(job) && !job.canceled) {
            await this.waitForItem(job);
            continue;
          }
          break;
        }
        const settling = inflight;
        inflight = null;
        await settling;
        continue;
      }
      if (!job.pipeline) {
        await this.transferFile(job, file);
        continue;
      }
      const previous = inflight;
      inflight = this.transferFile(job, file);
      if (previous) await previous;
    }
    await inflight;
  }

  private nextFile(job: Job): PlanFile | undefined {
    for (const item of job.items) {
      if (item.userPaused || item.canceled) continue;
      const file = item.queue.shift();
      if (file) return file;
    }
    return undefined;
  }

  private hasQueuedFiles(job: Job): boolean {
    return job.items.some((item) => item.queue.length > 0);
  }

  private async waitForItem(job: Job): Promise<void> {
    if (job.canceled) return;
    await new Promise<void>((resolve) => job.itemWaiters.push(resolve));
  }

  private wakeItemWaiters(job: Job): void {
    for (const wake of job.itemWaiters.splice(0)) wake();
  }

  /** Where the file goes once conflicts are answered; null to skip it. */
  private finalPathFor(job: Job, file: PlanFile): string | null {
    if (file.fixedFinalPath) return file.fixedFinalPath;
    const conflict = job.conflicts.get(file.relPath);
    const slash = file.relPath.lastIndexOf("/");
    const dir = slash === -1 ? job.request.destDir : joinPath(job.request.destDir, file.relPath.slice(0, slash));
    let name = slash === -1 ? file.relPath : file.relPath.slice(slash + 1);

    if (conflict?.action === "skip") return null;
    if (conflict?.action === "keepBoth") {
      const names = job.destNames.get(dir) ?? new Set();
      name = keepBothName(names, name);
      names.add(name);
      job.destNames.set(dir, names);
    }
    return joinPath(dir, name);
  }

  /** The copy of this file, made on its first try and kept across retries; null to skip the file. */
  private copyFor(job: Job, file: PlanFile): FileCopy | null {
    if (file.copy) return file.copy;
    const finalPath = this.finalPathFor(job, file);
    if (finalPath === null) return null;
    const { relPath, item } = file;
    const addDone = (bytes: number): void => {
      job.doneBytes += bytes;
      item.doneBytes += bytes;
    };
    const record = (update: JournalFileUpdate): void => {
      const journalId = job.journalId;
      if (journalId) this.journalWrite(job, () => this.journal!.updateFiles(journalId, [{ relPath, update }]));
    };
    file.copy = new FileCopy({
      label: relPath,
      from: { endpoint: job.from, ref: job.request.from },
      to: { endpoint: job.to, ref: job.request.to },
      source: {
        kind: "fixed",
        path: joinPath(job.request.sourceBase, relPath),
        size: file.size,
        mtimeMs: file.mtimeMs,
        mode: file.mode,
      },
      finalPath,
      timeoutMs: () => this.stallTimeoutMs,
      maxRetries: () => this.maxChannelRetries,
      verify: job.request.verification === "sha256",
      limiter: this.limiter,
      sharedChannel: job.canMultiplex,
      rangeSlots: () => (job.pipeline ? Math.max(1, job.streamConcurrency - Math.max(0, job.largeInFlight - 1)) : 1),
      hooks: {
        beforeStaging: (stagingPath) => record({ state: "copying", finalPath, stagingPath }),
        beforeCommit: (expectedDigest) => record({ state: "commitIntent", finalPath, expectedDigest }),
        committed: () => {
          job.doneFiles++;
          item.doneFiles++;
          file.completed = true;
          file.copy = undefined;
          try {
            record({ state: "completed", finalPath, stagingPath: null });
          } catch {
            // The file is in place; the stop and its error are already reported.
          }
        },
        ...(file.planned ? { check: (phase: "start" | "commit") => this.checkPrepared(job, file, finalPath, phase) } : {}),
        copied: (bytes) => {
          addDone(bytes);
          const now = Date.now();
          this.pushRateSample(job.samples, now, job.doneBytes);
          this.pushRateSample(item.samples, now, item.doneBytes);
          this.emit(job);
        },
        returned: (bytes, reason) => {
          if (reason === "stagingLost") addDone(-bytes);
          else this.keepRateThrough(job, item, () => addDone(-bytes));
        },
        verifying: (checkedBytes, totalBytes) => {
          const flight = job.inFlight.get(relPath);
          if (flight) flight.verification = { relPath, checkedBytes, totalBytes };
          this.emit(job, checkedBytes === 0);
        },
        interrupted: () => {
          if (job.canceled || item.canceled || job.journalFailed) return "stop";
          if (this.sessionDown(job)) {
            this.setAutoPaused(job, true);
            return "resume";
          }
          return job.userPaused || job.autoPaused || item.userPaused ? "resume" : undefined;
        },
      },
    });
    return file.copy;
  }

  private excludeFileBytes(job: Job, file: PlanFile): void {
    if (file.excluded) return;
    file.excluded = true;
    const bytes = Math.max(0, file.size - (file.copy?.checkpoint ?? 0));
    job.excludedBytes += bytes;
    file.item.excludedBytes += bytes;
  }

  private skipCanceledFile(job: Job, file: PlanFile): void {
    if (file.completed || file.canceled) return;
    file.canceled = true;
    job.skippedFiles++;
    file.item.skippedFiles++;
    this.excludeFileBytes(job, file);
    this.settleItem(file.item);
    this.emit(job);
  }

  /** Whether the file must not start now. A canceled file is skipped, and a paused one goes back in its queue. */
  private heldBack(job: Job, file: PlanFile): boolean {
    const item = file.item;
    if (job.canceled || job.journalFailed) return true;
    if (item.canceled) {
      this.skipCanceledFile(job, file);
      return true;
    }
    if (job.userPaused || job.autoPaused || item.userPaused) {
      item.queue.unshift(file);
      return true;
    }
    return false;
  }

  private async transferFile(job: Job, file: PlanFile): Promise<void> {
    if (this.heldBack(job, file)) return;
    const item = file.item;
    const copy = this.copyFor(job, file);
    if (!copy) {
      job.skippedFiles++;
      file.item.skippedFiles++;
      this.excludeFileBytes(job, file);
      this.settleItem(file.item);
      this.emit(job);
      return;
    }
    const isLarge = file.size > SMALL_FILE_THRESHOLD;
    if (isLarge) {
      await this.acquireLargeSlot(job);
      // A pause or cancel aborts files in flight, so it does not reach one that waits here.
      if (this.heldBack(job, file)) {
        this.releaseLargeSlot(job);
        return;
      }
    }
    item.runningFiles++;
    if (!item.startedAt) item.startedAt = Date.now();
    const flight: InFlight = { relPath: file.relPath, item, controller: new AbortController() };
    job.inFlight.set(file.relPath, flight);
    this.emit(job);
    try {
      // The job is stopping and has reported why.
      if (job.journalFailed) return;
      const outcome = await copy.run(flight.controller.signal);
      if (outcome.status === "copied") return;
      if (outcome.status === "resume" && !job.canceled && !item.canceled) {
        item.queue.unshift(file);
        return;
      }
      copy.discard();
      if (item.canceled) this.skipCanceledFile(job, file);
      else if (outcome.status === "failed" && !job.canceled && !(job.journalFailed && !outcome.commitIssued)) {
        const message = outcome.commitIssued
          ? `Could not confirm replacement of ${file.relPath}; check the destination before retrying. ${outcome.error.message}`
          : outcome.error.message;
        job.errors.push({ relPath: file.relPath, message });
        item.errors.push(message);
        item.failedFiles++;
        file.failed = true;
      }
    } finally {
      if (isLarge) this.releaseLargeSlot(job);
      item.runningFiles = Math.max(0, item.runningFiles - 1);
      this.settleItem(item);
      if (item.runningFiles === 0) this.flushSpeedSample(item, item.doneBytes);
      job.inFlight.delete(file.relPath);
      this.emit(job);
    }
  }

  private sessionDown(job: Job): boolean {
    const sftpRefs = [job.request.from, job.request.to].filter((r) => r.kind === "sftp");
    if (sftpRefs.length === 0) return false;
    return sftpRefs.some((r) => {
      try {
        return this.sessions.status((r as { sessionId: string }).sessionId) !== "connected";
      } catch {
        return true;
      }
    });
  }

  private setAutoPaused(job: Job, value: boolean): void {
    if (job.autoPaused === value) return;
    job.autoPaused = value;
    if (job.state === "running" || job.state === "paused") {
      job.state = value || job.userPaused ? "paused" : "running";
    }
    if (value) {
      this.flushSpeedSample(job, job.doneBytes);
      this.flushItemSpeeds(job, true);
      job.lastSpeedSampleAt = 0;
      // Streams on the dead connection may never reject on their own —
      // destroy them so workers fall into the requeue path deterministically.
      this.abortInFlight(job);
    } else if (!job.userPaused) {
      const waiters = job.resumeWaiters.splice(0);
      for (const w of waiters) w();
    }
    this.emit(job, true);
  }

  /** §3.3: session drops pause affected jobs instead of failing every item. */
  handleSessionStatus(event: SessionStatusEvent): void {
    for (const job of this.jobs.values()) {
      if (!["running", "paused", "waiting", "enumerating"].includes(job.state)) continue;
      const uses = [job.request.from, job.request.to].some((r) => r.kind === "sftp" && r.sessionId === event.sessionId);
      if (!uses) continue;
      if (event.status === "connected" && !this.sessionDown(job)) this.setAutoPaused(job, false);
      else if (event.status !== "connecting") this.setAutoPaused(job, true);
    }
  }

  pause(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== "running") return;
    job.userPaused = true;
    job.state = "paused";
    this.flushSpeedSample(job, job.doneBytes);
    this.flushItemSpeeds(job, true);
    job.lastSpeedSampleAt = 0;
    this.abortInFlight(job);
    this.emit(job, true);
  }

  resume(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (!job || job.state !== "paused") return;
    job.userPaused = false;
    if (!job.autoPaused) {
      job.state = "running";
      const waiters = job.resumeWaiters.splice(0);
      for (const w of waiters) w();
    }
    this.emit(job, true);
  }

  pauseItem(jobId: string, name: string): void {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL_TRANSFER_STATES.includes(job.state)) return;
    const item = job.items.find((candidate) => candidate.name === name);
    if (!item || item.canceled || item.userPaused) return;
    const processed = item.doneFiles + item.skippedFiles + item.failedFiles;
    if (item.totalFiles > 0 && processed >= item.totalFiles) return;
    item.userPaused = true;
    this.flushSpeedSample(item, item.doneBytes);
    item.lastSpeedSampleAt = 0;
    this.abortItemInFlight(job, item);
    this.emit(job, true);
  }

  resumeItem(jobId: string, name: string): void {
    const job = this.jobs.get(jobId);
    const item = job?.items.find((candidate) => candidate.name === name);
    if (!job || !item || !item.userPaused) return;
    item.userPaused = false;
    this.wakeItemWaiters(job);
    this.emit(job, true);
  }

  cancelItem(jobId: string, name: string): void {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL_TRANSFER_STATES.includes(job.state)) return;
    const item = job.items.find((candidate) => candidate.name === name);
    if (!item || item.canceled) return;
    // Recorded before anything stops, so a crash cannot resume a canceled item.
    if (job.journalId && job.manifestRecorded) {
      const journalId = job.journalId;
      const updates = [
        ...job.planDirs.filter((dir) => topSegment(dir) === name),
        ...job.planFiles.filter((file) => file.item === item && !file.completed).map((file) => file.relPath),
      ].map((relPath) => ({ relPath, update: { state: "canceled" } as const }));
      try {
        this.journalWrite(job, () => this.journal!.updateFiles(journalId, updates));
      } catch {
        // journalWrite stopped the job and reported the error.
      }
    }
    item.canceled = true;
    item.userPaused = false;
    item.finishedAt ??= Date.now();
    for (const file of job.planFiles) {
      if (
        file.item !== item ||
        file.completed ||
        file.canceled ||
        file.excluded ||
        file.failed ||
        job.inFlight.has(file.relPath)
      ) {
        continue;
      }
      file.canceled = true;
      job.skippedFiles++;
      item.skippedFiles++;
      this.excludeFileBytes(job, file);
    }
    item.queue = [];
    for (const conflict of job.conflicts.values()) {
      if (conflict.action !== null) continue;
      const file = job.planFiles.find((candidate) => candidate.relPath === conflict.relPath);
      if (file?.item === item) conflict.action = "skip";
    }
    this.settleItem(item);
    this.abortItemInFlight(job, item);
    job.conflictWaiter?.();
    this.wakeItemWaiters(job);
    this.emit(job, true);
  }

  cancel(jobId: string, { silent = false }: { silent?: boolean } = {}): void {
    const job = this.jobs.get(jobId);
    if (!job || TERMINAL_TRANSFER_STATES.includes(job.state)) return;
    if (job.journalId && this.journal) {
      // The cancel record comes before any cleanup, so a crash during cleanup
      // cannot bring the job back. Without it the staging files are kept.
      try {
        this.journal.setJobState(job.journalId, "canceled");
      } catch (err) {
        job.keepStaging = true;
        job.errors.push({
          relPath: "",
          message: `${(err as Error).message}. Partial files were kept so this transfer can be cleaned up later.`,
        });
      }
    }
    job.canceled = true;
    job.state = "canceled";
    job.finishedAt ??= Date.now();
    this.abortInFlight(job);
    job.conflictWaiter?.();
    for (const wake of this.slotWaiters.splice(0)) wake();
    const waiters = job.resumeWaiters.splice(0);
    for (const w of waiters) w();
    this.wakeItemWaiters(job);
    if (!silent) this.emit(job, true);
  }

  /**
   * Whether quitting now would save this job for the next launch: its record
   * and full file list are saved and no journal write has failed. A job
   * still waiting to start or still listing has no list yet, so quit cancels it.
   */
  private isSuspendable(job: Job): boolean {
    return (
      !TERMINAL_TRANSFER_STATES.includes(job.state) &&
      !job.canceled &&
      !!job.journalId &&
      job.manifestRecorded &&
      !job.journalFailed &&
      !job.keepStaging
    );
  }

  /** Unfinished jobs that quitting now would keep for the next launch. */
  suspendableCount(): number {
    return [...this.jobs.values()].filter((job) => this.isSuspendable(job)).length;
  }

  /** Unfinished jobs (queued, running, paused, waiting on a conflict, cleaning up). */
  activeCount(): number {
    return this.unsettled.size;
  }

  /** True while the job with this id is queued or running (a retry counts). */
  isUnfinished(jobId: string): boolean {
    const job = this.jobs.get(jobId);
    return !!job && !TERMINAL_TRANSFER_STATES.includes(job.state);
  }

  /** Where a job reads from and writes to. */
  endpointsOf(jobId: string): { from: EndpointRef; to: EndpointRef } | null {
    const job = this.jobs.get(jobId);
    return job ? { from: job.request.from, to: job.request.to } : null;
  }

  /** Unfinished jobs that read from or write to this session. */
  unfinishedUsing(sessionId: string): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (TERMINAL_TRANSFER_STATES.includes(job.state)) continue;
      if ([job.request.from, job.request.to].some((r) => r.kind === "sftp" && r.sessionId === sessionId)) count++;
    }
    return count;
  }

  /** True while a job is still running or cleaning up its staging files. */
  hasActiveTransfers(): boolean {
    return this.activeCount() > 0;
  }

  /**
   * Cancel every unfinished job, abort its streams, and wait for the run
   * cleanup that removes `.crane-part` files. Bounded: a dead destination can
   * stall a remove, so callers log the timeout and continue quitting rather
   * than block the process forever.
   */
  async shutdown(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<{ timedOut: boolean; remaining: number }> {
    // Seal admission before the snapshot: no new enqueue or retry can create
    // staging work while this cleanup is running.
    this.beginShutdown();
    for (const job of this.jobs.values()) {
      if (!TERMINAL_TRANSFER_STATES.includes(job.state)) this.cancel(job.id);
    }
    return this.waitForUnsettled(timeoutMs);
  }

  /**
   * Quit: keep what can be recovered, cancel the rest. A recoverable job stops
   * its streams without a cancel record, and once they settle saves itself as
   * suspended, then removes its partial files (partial bytes are never reused
   * after a restart). Any other job is canceled and cleaned up as before.
   * Sessions must stay connected until this settles. Bounded like shutdown;
   * a second call only waits again.
   */
  async suspend(timeoutMs = SHUTDOWN_TIMEOUT_MS): Promise<{ timedOut: boolean; remaining: number; suspended: number }> {
    this.beginShutdown();
    let suspended = 0;
    for (const job of this.jobs.values()) {
      if (TERMINAL_TRANSFER_STATES.includes(job.state)) continue;
      if (!this.isSuspendable(job)) {
        this.cancel(job.id);
        continue;
      }
      suspended++;
      this.stopForSuspend(job);
    }
    const result = await this.waitForUnsettled(timeoutMs);
    return { ...result, suspended };
  }

  /** Stop a job like cancel does, but without a cancel record: the job stays resumable. */
  private stopForSuspend(job: Job): void {
    job.suspended = true;
    job.canceled = true;
    job.state = "canceled";
    job.finishedAt ??= Date.now();
    this.abortInFlight(job);
    job.conflictWaiter?.();
    for (const wake of this.slotWaiters.splice(0)) wake();
    for (const wake of job.resumeWaiters.splice(0)) wake();
    this.wakeItemWaiters(job);
    this.emit(job, true);
  }

  private async waitForUnsettled(timeoutMs: number): Promise<{ timedOut: boolean; remaining: number }> {
    const pending = [...this.unsettled];
    if (pending.length === 0) return { timedOut: false, remaining: 0 };
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      Promise.allSettled(pending).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    return { timedOut, remaining: this.unsettled.size };
  }

  /**
   * Re-run a failed/canceled job (restart-only resume, §3.4): the scan repeats
   * so a changed source is picked up, but files the old attempt committed are
   * kept when the source still matches, so a retry never copies them twice.
   */
  retry(jobId: string): void {
    if (this.shuttingDown) throw new Error("Crane is closing; transfers cannot be retried");
    const old = this.jobs.get(jobId);
    if (!old || old.suspended || !["failed", "canceled"].includes(old.state)) return;
    // A prepared copy keeps its approved list: retry never rescans or widens it.
    const job = new Job(jobId, old.request, old.prepared);
    job.journalEndpoints = old.journalEndpoints;
    job.startedBy = old.startedBy;
    job.conflictPolicy = old.conflictPolicy;
    this.jobs.set(jobId, job);
    this.emit(job, true);
    job.settled = old.settled.then(() => {
      // The retry keeps its own record; the old one is no longer resumable.
      this.forgetJournal(old);
      for (const file of old.planFiles) {
        if (file.completed) job.previousCompleted.set(file.relPath, { size: file.size, scanMtimeMs: file.scanMtimeMs });
      }
      return this.run(job);
    });
    this.track(job.settled);
  }

  remove(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job && !TERMINAL_TRANSFER_STATES.includes(job.state)) this.cancel(jobId, { silent: true });
    if (job) void job.settled.then(() => this.forgetJournal(job));
    this.jobs.delete(jobId);
    this.order = this.order.filter((id) => id !== jobId);
  }

  /** Best effort: a record that still owns staging files stays as cleanup-pending. */
  private forgetJournal(job: Job): void {
    // A suspended job is kept for the next launch even if its row is cleared.
    if (!job.journalId || !this.journal || job.keepStaging || job.suspended) return;
    try {
      this.journal.discard(job.journalId);
    } catch {
      // Left for review after a restart.
    }
  }

  private abortInFlight(job: Job): void {
    for (const wake of job.largeWaiters.splice(0)) wake();
    for (const flight of job.inFlight.values()) flight.controller.abort(new Error("Transfer interrupted"));
  }

  private abortItemInFlight(job: Job, item: PlanItem): void {
    for (const flight of job.inFlight.values()) {
      if (flight.item === item) flight.controller.abort(new Error("Transfer interrupted"));
    }
  }
}
