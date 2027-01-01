import {
  type EndpointSecurityPolicy,
  type InterruptedTransfer,
  type InterruptedTransferDetails,
  type InterruptedTransferDiscardResult,
  type JournalCopyOptions,
  type JournalEndpoint,
  type JournalFileKind,
  type JournalFileState,
  type JournalJobState,
  type RecordedProgress,
  type RecoveryBlock,
  TRANSFER_JOURNAL_VERSION,
} from "@shared/transfer/transfer-recovery.types";
import { type FavoriteDirectory, endpointBlock, isRecoverableProtocol, securityPolicyFor } from "./transfer-recovery-endpoint";
import { localPath, remotePath } from "@shared/path/path.utils";
import type Database from "better-sqlite3";
import type { Favorite } from "@shared/favorite/favorite.types";
import { randomUUID } from "crypto";

/**
 * Durable record of copy jobs, so an unfinished one can be reviewed after a
 * restart. Unlike transfer history this is correctness-relevant: every write
 * runs in a transaction and a failure throws a TransferJournalError, so the
 * caller can stop before an unjournaled copy or commit.
 *
 * The database and favorites are injected; this module never imports
 * Electron or the app database, so TransferQueue can use it in tests.
 */

const JOB_STATES: readonly JournalJobState[] = [
  "enumerating",
  "active",
  "suspended",
  "cleanupPending",
  "completed",
  "canceled",
];
const TERMINAL_STATES: readonly JournalJobState[] = ["completed", "canceled"];
const FILE_KINDS: readonly JournalFileKind[] = ["file", "dir"];
const FILE_STATES: readonly JournalFileState[] = [
  "pending",
  "copying",
  "commitIntent",
  "completed",
  "skipped",
  "failed",
  "canceled",
];
const VERIFICATION_MODES = ["metadata", "sha256"] as const;
const SAFE_SEGMENT = /^[^/\0\r\n]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PATH = 4096;

export class TransferJournalError extends Error {
  readonly code = "EJOURNAL";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransferJournalError";
  }
}

export interface NewJournalJob {
  from: JournalEndpoint;
  to: JournalEndpoint;
  sourceBase: string;
  destDir: string;
  names: readonly string[];
  options: JournalCopyOptions;
}

export interface JournalManifestEntry {
  relPath: string;
  kind: JournalFileKind;
  /** Source size and modification time when the manifest was taken. */
  size?: number;
  mtimeMs?: number;
  /** Chosen destination path. */
  finalPath?: string;
  /** Defaults to pending; skipped and canceled entries stay excluded from recovery. */
  state?: JournalFileState;
}

export interface JournalFileUpdate {
  state: JournalFileState;
  /** undefined keeps the stored value; null clears it. */
  finalPath?: string | null;
  stagingPath?: string | null;
  expectedDigest?: string | null;
}

export interface JournalFile {
  relPath: string;
  kind: JournalFileKind;
  state: JournalFileState;
  size: number | null;
  mtimeMs: number | null;
  finalPath: string | null;
  stagingPath: string | null;
  expectedDigest: string | null;
  updatedAt: number;
}

export interface JournalJob extends InterruptedTransferDetails {
  files: JournalFile[];
}

/**
 * Whether a saved job may run. Malformed records, records from a newer
 * version, terminal jobs, and jobs whose favorites changed never may.
 */
export type JournalLoadResult =
  | { ok: true; job: JournalJob }
  | { ok: false; reason: "notFound" | "malformed" | "newerVersion" | "terminal" }
  | { ok: false; reason: "blocked"; blocks: RecoveryBlock[] };

interface JobRow {
  id: unknown;
  record_version: unknown;
  state: unknown;
  operation: unknown;
  source_endpoint: unknown;
  dest_endpoint: unknown;
  source_base: unknown;
  dest_dir: unknown;
  names: unknown;
  options: unknown;
  created_at: unknown;
  updated_at: unknown;
}

interface FileRow {
  rel_path: unknown;
  kind: unknown;
  state: unknown;
  size: unknown;
  mtime_ms: unknown;
  final_path: unknown;
  staging_path: unknown;
  expected_digest: unknown;
  updated_at: unknown;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; reason: "malformed" | "newerVersion"; recordVersion: number | null };

function malformed<T>(recordVersion: number | null = null): Parsed<T> {
  return { ok: false, reason: "malformed", recordVersion };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Either side may be local, so a path may be absolute by the server's rules or this computer's. */
function isAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || !(remotePath.isAbsolute(value) || localPath.isAbsolute(value))) return false;
  return value.length <= MAX_PATH && !value.includes("\0");
}

function isSafeName(value: unknown): value is string {
  return typeof value === "string" && SAFE_SEGMENT.test(value) && value !== "." && value !== "..";
}

function isRelPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_PATH && value.split("/").every(isSafeName);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseSecurity(value: unknown): EndpointSecurityPolicy | null {
  if (!isRecord(value)) return null;
  if (value.kind === "sshHostKey" || value.kind === "plaintext") {
    return hasExactKeys(value, ["kind"]) ? { kind: value.kind } : null;
  }
  if (value.kind === "tls" && hasExactKeys(value, ["kind", "rejectUnauthorized"])) {
    return typeof value.rejectUnauthorized === "boolean" ? { kind: "tls", rejectUnauthorized: value.rejectUnauthorized } : null;
  }
  return null;
}

/**
 * Strict: unknown keys make the endpoint malformed, so a record can never
 * carry an extra field (such as a secret) through this parser.
 */
export function parseJournalEndpoint(value: unknown): JournalEndpoint | null {
  if (!isRecord(value)) return null;
  if (value.kind === "local") return hasExactKeys(value, ["kind"]) ? { kind: "local" } : null;
  if (value.kind !== "favorite") return null;
  if (!hasExactKeys(value, ["kind", "favoriteId", "protocol", "host", "port", "username", "security"])) return null;
  const { favoriteId, protocol, host, port, username } = value;
  if (typeof favoriteId !== "string" || favoriteId === "" || favoriteId.length > 256) return null;
  if (typeof protocol !== "string" || !isRecoverableProtocol(protocol)) return null;
  if (typeof host !== "string" || host === "") return null;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (typeof username !== "string") return null;
  const security = parseSecurity(value.security);
  // The policy kind must fit the protocol: an FTPS record cannot claim plaintext.
  if (!security || security.kind !== securityPolicyFor(protocol, undefined).kind) return null;
  return { kind: "favorite", favoriteId, protocol, host, port, username, security };
}

function parseOptions(value: unknown): JournalCopyOptions | null {
  if (!isRecord(value) || !hasExactKeys(value, ["verification"])) return null;
  return isOneOf(VERIFICATION_MODES, value.verification) ? { verification: value.verification } : null;
}

function parseNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every(isSafeName)) return null;
  return new Set(value).size === value.length ? [...value] : null;
}

function optionalNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
}

function optionalPath(value: unknown): value is string | null {
  return value === null || isAbsolutePath(value);
}

function parseFile(row: FileRow, names: ReadonlySet<string>): JournalFile | null {
  if (!isRelPath(row.rel_path) || !names.has(row.rel_path.split("/")[0])) return null;
  if (!isOneOf(FILE_KINDS, row.kind) || !isOneOf(FILE_STATES, row.state)) return null;
  if (!optionalNumber(row.size) || !optionalNumber(row.mtime_ms)) return null;
  if (!optionalPath(row.final_path) || !optionalPath(row.staging_path)) return null;
  if (row.expected_digest !== null && typeof row.expected_digest !== "string") return null;
  if (!isTimestamp(row.updated_at)) return null;
  return {
    relPath: row.rel_path,
    kind: row.kind,
    state: row.state,
    size: row.size,
    mtimeMs: row.mtime_ms,
    finalPath: row.final_path,
    stagingPath: row.staging_path,
    expectedDigest: row.expected_digest,
    updatedAt: row.updated_at,
  };
}

function validateUpdate(update: JournalFileUpdate): void {
  if (!isOneOf(FILE_STATES, update.state)) throw new TransferJournalError("Invalid file state for the journal");
  if (update.finalPath !== undefined && !optionalPath(update.finalPath)) throw new TransferJournalError("Invalid final path");
  if (update.stagingPath !== undefined && !optionalPath(update.stagingPath))
    throw new TransferJournalError("Invalid staging path");
  if (update.expectedDigest !== undefined && update.expectedDigest !== null && typeof update.expectedDigest !== "string") {
    throw new TransferJournalError("Invalid digest");
  }
}

function progressOf(files: readonly JournalFile[]): RecordedProgress {
  const progress: RecordedProgress = { totalFiles: 0, completedFiles: 0, totalBytes: 0, completedBytes: 0 };
  for (const file of files) {
    if (file.kind !== "file" || file.state === "canceled" || file.state === "skipped") continue;
    progress.totalFiles++;
    progress.totalBytes += file.size ?? 0;
    if (file.state === "completed") {
      progress.completedFiles++;
      progress.completedBytes += file.size ?? 0;
    }
  }
  return progress;
}

function parseJob(row: JobRow, fileRows: readonly FileRow[]): Parsed<JournalJob> {
  const version = row.record_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return malformed();
  if (version > TRANSFER_JOURNAL_VERSION) return { ok: false, reason: "newerVersion", recordVersion: version };
  if (typeof row.id !== "string" || !UUID.test(row.id)) return malformed(version);
  if (!isOneOf(JOB_STATES, row.state) || row.operation !== "copy") return malformed(version);
  const from = parseJournalEndpoint(parseJson(row.source_endpoint));
  const to = parseJournalEndpoint(parseJson(row.dest_endpoint));
  const names = parseNames(parseJson(row.names));
  const options = parseOptions(parseJson(row.options));
  if (!from || !to || !names || !options) return malformed(version);
  if (!isAbsolutePath(row.source_base) || !isAbsolutePath(row.dest_dir)) return malformed(version);
  if (!isTimestamp(row.created_at) || !isTimestamp(row.updated_at)) return malformed(version);
  const nameSet = new Set(names);
  const files: JournalFile[] = [];
  for (const fileRow of fileRows) {
    const file = parseFile(fileRow, nameSet);
    if (!file) return malformed(version);
    files.push(file);
  }
  return {
    ok: true,
    value: {
      id: row.id,
      state: row.state,
      from,
      to,
      sourceBase: row.source_base,
      destDir: row.dest_dir,
      names,
      options,
      progress: progressOf(files),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      files,
    },
  };
}

function blocksFor(job: JournalJob, favoritesById: ReadonlyMap<string, Favorite>): RecoveryBlock[] {
  const blocks: RecoveryBlock[] = [];
  const source = endpointBlock(job.from, favoritesById);
  if (source) blocks.push({ side: "source", code: source });
  const destination = endpointBlock(job.to, favoritesById);
  if (destination) blocks.push({ side: "destination", code: destination });
  return blocks;
}

function detailsOf(job: JournalJob): InterruptedTransferDetails {
  return {
    id: job.id,
    state: job.state,
    from: job.from,
    to: job.to,
    sourceBase: job.sourceBase,
    destDir: job.destDir,
    names: job.names,
    options: job.options,
    progress: job.progress,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

/** Explicit field pick, so the stored JSON is exactly a JournalEndpoint. */
function serializeEndpoint(endpoint: JournalEndpoint): string {
  const parsed = parseJournalEndpoint(endpoint);
  if (!parsed) throw new TransferJournalError("Invalid transfer endpoint for the journal");
  return JSON.stringify(parsed);
}

export class TransferJournal {
  constructor(
    private db: Database.Database,
    private favorites: FavoriteDirectory,
    private now: () => number = Date.now,
  ) {}

  /** Run a required write in one transaction; any failure surfaces as TransferJournalError. */
  private write<T>(what: string, fn: () => T): T {
    try {
      return this.db.transaction(fn)();
    } catch (err) {
      if (err instanceof TransferJournalError) throw err;
      throw new TransferJournalError(`Could not save transfer recovery state (${what})`, { cause: err });
    }
  }

  private jobRow(id: string): JobRow | undefined {
    return this.db.prepare("SELECT * FROM transfer_jobs WHERE id = ?").get(id) as JobRow | undefined;
  }

  private fileRows(id: string): FileRow[] {
    return this.db.prepare("SELECT * FROM transfer_job_files WHERE job_id = ? ORDER BY rel_path").all(id) as FileRow[];
  }

  private touch(id: string, state?: JournalJobState): void {
    const result = state
      ? this.db.prepare("UPDATE transfer_jobs SET state = ?, updated_at = ? WHERE id = ?").run(state, this.now(), id)
      : this.db.prepare("UPDATE transfer_jobs SET updated_at = ? WHERE id = ?").run(this.now(), id);
    if (result.changes !== 1) throw new TransferJournalError("Transfer recovery record not found");
  }

  private currentState(id: string): JournalJobState {
    const row = this.db.prepare("SELECT state FROM transfer_jobs WHERE id = ?").get(id) as { state: unknown } | undefined;
    if (!row) throw new TransferJournalError("Transfer recovery record not found");
    if (!isOneOf(JOB_STATES, row.state)) throw new TransferJournalError("Transfer recovery record is unreadable");
    return row.state;
  }

  /** Record a job before its source is listed. Returns its stable id, separate from the queue's display id. */
  createJob(input: NewJournalJob): string {
    const names = parseNames([...input.names]);
    if (!names) throw new TransferJournalError("Invalid selected names for the journal");
    if (!isAbsolutePath(input.sourceBase) || !isAbsolutePath(input.destDir)) {
      throw new TransferJournalError("Invalid transfer paths for the journal");
    }
    const options = parseOptions(input.options);
    if (!options) throw new TransferJournalError("Invalid copy options for the journal");
    const source = serializeEndpoint(input.from);
    const dest = serializeEndpoint(input.to);
    const id = randomUUID();
    const now = this.now();
    this.write("create job", () => {
      this.db
        .prepare(
          `INSERT INTO transfer_jobs
             (id, record_version, state, operation, source_endpoint, dest_endpoint, source_base, dest_dir, names, options, created_at, updated_at)
           VALUES (?, ?, 'enumerating', 'copy', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          TRANSFER_JOURNAL_VERSION,
          source,
          dest,
          input.sourceBase,
          input.destDir,
          JSON.stringify(names),
          JSON.stringify({ verification: options.verification }),
          now,
          now,
        );
    });
    return id;
  }

  /**
   * Save the complete manifest in one transaction and mark the job active.
   * Only an enumerating job accepts one: the manifest is never extended.
   */
  recordManifest(jobId: string, entries: readonly JournalManifestEntry[]): void {
    this.write("save manifest", () => {
      if (this.currentState(jobId) !== "enumerating") {
        throw new TransferJournalError("The transfer manifest was already saved");
      }
      const row = this.jobRow(jobId)!;
      const names = new Set(parseNames(parseJson(row.names)) ?? []);
      const insert = this.db.prepare(
        `INSERT INTO transfer_job_files (job_id, rel_path, kind, state, size, mtime_ms, final_path, staging_path, expected_digest, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
      );
      const now = this.now();
      for (const entry of entries) {
        if (!isRelPath(entry.relPath) || !names.has(entry.relPath.split("/")[0])) {
          throw new TransferJournalError("Invalid path in the transfer manifest");
        }
        if (!isOneOf(FILE_KINDS, entry.kind) || !isOneOf(FILE_STATES, entry.state ?? "pending")) {
          throw new TransferJournalError("Invalid entry in the transfer manifest");
        }
        if (
          !optionalNumber(entry.size ?? null) ||
          !optionalNumber(entry.mtimeMs ?? null) ||
          !optionalPath(entry.finalPath ?? null)
        ) {
          throw new TransferJournalError("Invalid entry in the transfer manifest");
        }
        insert.run(
          jobId,
          entry.relPath,
          entry.kind,
          entry.state ?? "pending",
          entry.size ?? null,
          entry.mtimeMs ?? null,
          entry.finalPath ?? null,
          now,
        );
      }
      this.touch(jobId, "active");
    });
  }

  /** Move one manifest entry to a new lifecycle state. Throws when the entry is not recorded. */
  updateFile(jobId: string, relPath: string, update: JournalFileUpdate): void {
    this.updateFiles(jobId, [{ relPath, update }]);
  }

  /**
   * Move several manifest entries in one transaction: all of them change or
   * none do. Used for decisions made together, so a large job does not pay
   * one transaction per file.
   */
  updateFiles(jobId: string, updates: readonly { relPath: string; update: JournalFileUpdate }[]): void {
    for (const { update } of updates) validateUpdate(update);
    if (updates.length === 0) return;
    this.write("update file", () => {
      for (const { relPath, update } of updates) this.applyUpdate(jobId, relPath, update);
      this.touch(jobId);
    });
  }

  private applyUpdate(jobId: string, relPath: string, update: JournalFileUpdate): void {
    const sets = ["state = ?", "updated_at = ?"];
    const values: unknown[] = [update.state, this.now()];
    const optional: [string, string | null | undefined][] = [
      ["final_path", update.finalPath],
      ["staging_path", update.stagingPath],
      ["expected_digest", update.expectedDigest],
    ];
    for (const [column, value] of optional) {
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(value);
    }
    const result = this.db
      .prepare(`UPDATE transfer_job_files SET ${sets.join(", ")} WHERE job_id = ? AND rel_path = ?`)
      .run(...values, jobId, relPath);
    if (result.changes !== 1) throw new TransferJournalError("Transfer manifest entry not found");
  }

  /**
   * Forget staging paths whose files were removed. An entry changes only while
   * it still records exactly that path, so a newer staging path is never lost.
   */
  clearStaging(jobId: string, removed: readonly { relPath: string; stagingPath: string }[]): void {
    if (removed.length === 0) return;
    this.write("clear staging", () => {
      const clear = this.db.prepare(
        "UPDATE transfer_job_files SET staging_path = NULL, updated_at = ? WHERE job_id = ? AND rel_path = ? AND staging_path = ?",
      );
      for (const { relPath, stagingPath } of removed) clear.run(this.now(), jobId, relPath, stagingPath);
      this.touch(jobId);
    });
  }

  /** True when this job records exactly this staging path for this entry. */
  ownsStaging(jobId: string, relPath: string, stagingPath: string): boolean {
    const row = this.db
      .prepare("SELECT staging_path FROM transfer_job_files WHERE job_id = ? AND rel_path = ?")
      .get(jobId, relPath) as { staging_path: unknown } | undefined;
    return row !== undefined && row.staging_path === stagingPath;
  }

  /**
   * Claim a reviewed job for execution. Fails unless the record is still
   * exactly as reviewed (same updated_at) and not terminal or being cleaned
   * up, so a stale review or a second resume cannot run it.
   */
  beginRecovery(jobId: string, reviewedUpdatedAt: number): void {
    this.write("resume job", () => {
      const row = this.db.prepare("SELECT state, updated_at FROM transfer_jobs WHERE id = ?").get(jobId) as
        { state: unknown; updated_at: unknown } | undefined;
      if (!row) throw new TransferJournalError("Transfer recovery record not found");
      if (row.state !== "active" && row.state !== "suspended") {
        throw new TransferJournalError("This transfer can no longer be resumed");
      }
      if (row.updated_at !== reviewedUpdatedAt) {
        throw new TransferJournalError("This transfer changed since it was reviewed. Review it again.");
      }
      // Strictly later than the reviewed value, so the same review never claims it twice.
      this.db
        .prepare("UPDATE transfer_jobs SET state = 'active', updated_at = ? WHERE id = ?")
        .run(Math.max(this.now(), reviewedUpdatedAt + 1), jobId);
    });
  }

  setJobState(jobId: string, state: JournalJobState): void {
    if (!isOneOf(JOB_STATES, state)) throw new TransferJournalError("Invalid job state for the journal");
    this.write("update job", () => this.touch(jobId, state));
  }

  private favoritesById(): Map<string, Favorite> {
    return new Map(this.favorites.listFavorites().map((favorite) => [favorite.id, favorite]));
  }

  /**
   * Jobs an earlier run left unfinished, oldest first. Reads only the local
   * database: no login, connection, or file write happens here.
   */
  listInterrupted(): InterruptedTransfer[] {
    const rows = this.db
      .prepare("SELECT * FROM transfer_jobs WHERE state IS NOT 'completed' AND state IS NOT 'canceled' ORDER BY created_at, id")
      .all() as JobRow[];
    const favorites = this.favoritesById();
    return rows.map((row): InterruptedTransfer => {
      const parsed = parseJob(row, this.fileRows(String(row.id)));
      if (!parsed.ok) {
        return { status: "unreadable", id: String(row.id), reason: parsed.reason, recordVersion: parsed.recordVersion };
      }
      const blocks = blocksFor(parsed.value, favorites);
      const details = detailsOf(parsed.value);
      return blocks.length > 0 ? { status: "blocked", blocks, ...details } : { status: "reviewable", ...details };
    });
  }

  /** The full validated record, only when it may run as recorded. */
  loadForExecution(jobId: string): JournalLoadResult {
    const row = this.jobRow(jobId);
    if (!row) return { ok: false, reason: "notFound" };
    const parsed = parseJob(row, this.fileRows(jobId));
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    if (TERMINAL_STATES.includes(parsed.value.state)) return { ok: false, reason: "terminal" };
    const blocks = blocksFor(parsed.value, this.favoritesById());
    if (blocks.length > 0) return { ok: false, reason: "blocked", blocks };
    return { ok: true, job: parsed.value };
  }

  /**
   * A readable record whose staging files may be cleaned up, terminal or not.
   * Its destination favorite is checked separately by the caller, which must
   * never follow a changed favorite to another server.
   */
  loadForCleanup(
    jobId: string,
  ): { ok: true; job: JournalJob } | { ok: false; reason: "notFound" | "malformed" | "newerVersion" } {
    const row = this.jobRow(jobId);
    if (!row) return { ok: false, reason: "notFound" };
    const parsed = parseJob(row, this.fileRows(jobId));
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    return { ok: true, job: parsed.value };
  }

  /**
   * Remove a record without cleaning anything up. Only for an explicit
   * Forget: any partial files it still lists are left where they are.
   */
  forget(jobId: string): void {
    this.write("forget job", () => {
      this.db.prepare("DELETE FROM transfer_job_files WHERE job_id = ?").run(jobId);
      this.db.prepare("DELETE FROM transfer_jobs WHERE id = ?").run(jobId);
    });
  }

  /**
   * Forget an interrupted job. A readable job that still owns staging files
   * is kept as cleanupPending so those files can be removed first; an
   * unreadable record is removed outright and its paths are never trusted
   * for cleanup.
   */
  discard(jobId: string): InterruptedTransferDiscardResult {
    return this.write("discard job", () => {
      const row = this.jobRow(jobId);
      if (!row) return { removed: true };
      const parsed = parseJob(row, this.fileRows(jobId));
      // Any recorded staging path counts: a canceled or failed entry keeps its
      // path when removing the file failed, and that file still needs cleanup.
      const ownsStaging = parsed.ok && parsed.value.files.some((file) => file.stagingPath !== null);
      if (ownsStaging) {
        this.touch(jobId, "cleanupPending");
        return { removed: false };
      }
      this.db.prepare("DELETE FROM transfer_job_files WHERE job_id = ?").run(jobId);
      this.db.prepare("DELETE FROM transfer_jobs WHERE id = ?").run(jobId);
      return { removed: true };
    });
  }
}
