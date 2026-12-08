import { type TransferEndpoint, makeEndpoint } from "./transfer/transfer-endpoint";
import { app, shell } from "electron";
import { createHash, randomUUID } from "crypto";
import { createReadStream, createWriteStream, promises as fs, linkSync, statSync, unlinkSync } from "fs";
import { dirname, isAbsolute, join, relative, sep } from "path";
import type { FileHandle } from "fs/promises";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import type { RecoveredEditsNotice } from "@shared/edit/edit.types";
import type { SessionManager } from "./sftp/session-manager";
import { Transform } from "stream";
import { log } from "./logger";
import { pipeline } from "stream/promises";

export interface EditEvent {
  kind: "uploaded" | "error";
  remotePath: string;
  localPath: string;
  message?: string;
}

const DEFAULT_SAVE_DEBOUNCE_MS = 800;
const DEFAULT_POLL_INTERVAL_MS = 1000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000;
const ABORT_WAIT_MS = 2_000;
/** Leave room for the timestamp, collision suffix and separators in a 255-byte component. */
const MAX_FILE_NAME_BYTES = 200;
const EDITED_FILES_DIR = "Edited Files";
const CLEANUP_DIR = "Edit Cleanup";
const UNKNOWN_SERVER = "Unknown server";
const MANIFEST_FILE = "edit-sessions.json";
const OS_JUNK_FILE = ".DS_Store";
const DOWNLOAD_SUFFIX = ".download";
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface EditSessionsOptions {
  saveDebounceMs?: number;
  pollIntervalMs?: number;
  uploadTimeoutMs?: number;
  /** Test seam: runs after a folder is classified as clean and before it moves to Edit Cleanup. */
  beforeQuarantine?: (folderPath: string) => void | Promise<void>;
  /** Test seam: runs after the upload pre-stat and before the local read starts. */
  beforeUploadRead?: (localPath: string) => void;
  /** Test seam: runs after the quarantine hash and before the final stat. */
  afterQuarantineHash?: (documentPath: string) => void | Promise<void>;
  /** Test seam: runs after the quarantine re-check and before the final identity check. */
  beforeQuarantineDelete?: (documentPath: string) => void | Promise<void>;
}

interface EditStat {
  size: number;
  mtimeNs: string;
}

interface EditBaseline extends EditStat {
  hash: string;
}

interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/**
 * One edited file on disk. The session folder is the recovery item:
 * `<server>/<file name> <date time>/<file name>` under Edited Files.
 */
export interface EditEntry {
  id: string;
  /** Two plain segments: `<server>/<folder name>`. */
  folder: string;
  fileName: string;
  host: string;
  remotePath: string;
  /** Local content known to equal the server, or null before the download finishes. */
  baseline: EditBaseline | null;
  /** Sticky: true means Crane must never delete this folder. */
  kept: boolean;
  seen: boolean;
}

interface EditManifest {
  version: 1;
  items: EditEntry[];
}

interface EditSession {
  id: string;
  sessionId: string;
  host: string;
  remotePath: string;
  fileName: string;
  localPath: string;
  folderPath: string;
  remoteMode: number;
  endpoint: TransferEndpoint;
  uploading: boolean;
  dirty: boolean;
  closed: boolean;
  /** Local change counter; a successful upload advances uploadedRevision. */
  revision: number;
  uploadedRevision: number;
  pollTimer: NodeJS.Timeout | null;
  saveTimer: NodeJS.Timeout | null;
  pendingSize: number;
  pendingMtimeMs: number;
  abort: AbortController | null;
  uploadWaiters: (() => void)[];
}

function truncateBytes(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let result = "";
  let used = 0;
  for (const character of value) {
    const size = Buffer.byteLength(character);
    if (used + size > maxBytes) break;
    result += character;
    used += size;
  }
  return result;
}

function safeSegment(value: string): string {
  const cleaned = [...value]
    .map((character) => (character < " " || '<>:"/\\|?*'.includes(character) ? "_" : character))
    .join("")
    .trim();
  if (!cleaned) return "unknown";
  if (cleaned === "." || cleaned === "..") return "_";
  return cleaned;
}

function safeFileName(remotePath: string): string {
  const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
  const safe = safeSegment(name);
  if (Buffer.byteLength(safe) <= MAX_FILE_NAME_BYTES) return safe;
  const dot = safe.lastIndexOf(".");
  const extension = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
  const stem = extension ? safe.slice(0, dot) : safe;
  const truncated = truncateBytes(stem, MAX_FILE_NAME_BYTES - Buffer.byteLength(extension));
  return truncated ? `${truncated}${extension}` : truncateBytes(safe, MAX_FILE_NAME_BYTES) || "unknown";
}

function folderTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}.${pad(
    date.getMinutes(),
  )}.${pad(date.getSeconds())}`;
}

function plainName(value: string): boolean {
  return value.length > 0 && value !== "." && value !== ".." && !value.includes("/") && !value.includes("\0");
}

function folderSegments(folder: string): [string, string] | null {
  const parts = folder.split("/");
  if (parts.length !== 2) return null;
  const [server, name] = parts as [string, string];
  if (!plainName(server) || !plainName(name)) return null;
  return [server, name];
}

function sameBaseline(left: EditBaseline, right: EditBaseline): boolean {
  return left.size === right.size && left.mtimeNs === right.mtimeNs && left.hash === right.hash;
}

async function sha256File(path: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    await pipeline(createReadStream(path), hash);
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/** A pass-through that hashes and counts the bytes as they stream. */
function countingHash(): { transform: Transform; digest: () => { size: number; hash: string } } {
  const hash = createHash("sha256");
  let size = 0;
  const transform = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
  });
  return {
    transform,
    digest: () => ({ size, hash: hash.digest("hex") }),
  };
}

function parseEntry(value: unknown): EditEntry | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !ID_PATTERN.test(item.id)) return null;
  if (typeof item.folder !== "string") return null;
  const segments = folderSegments(item.folder);
  if (!segments) return null;
  if (typeof item.fileName !== "string" || !plainName(item.fileName)) return null;
  if (typeof item.host !== "string" || typeof item.remotePath !== "string") return null;
  if (typeof item.kept !== "boolean" || typeof item.seen !== "boolean") return null;
  let baseline: EditBaseline | null = null;
  if (item.baseline !== null) {
    if (!item.baseline || typeof item.baseline !== "object") return null;
    const candidate = item.baseline as { size?: unknown; mtimeNs?: unknown; hash?: unknown };
    if (typeof candidate.size !== "number" || !Number.isFinite(candidate.size) || candidate.size < 0) return null;
    if (typeof candidate.mtimeNs !== "string" || !/^\d+$/.test(candidate.mtimeNs)) return null;
    if (typeof candidate.hash !== "string" || !/^[0-9a-f]{64}$/i.test(candidate.hash)) return null;
    baseline = { size: candidate.size, mtimeNs: candidate.mtimeNs, hash: candidate.hash };
  }
  return {
    id: item.id,
    folder: segments.join("/"),
    fileName: item.fileName,
    host: item.host,
    remotePath: item.remotePath,
    baseline,
    kept: item.kept,
    seen: item.seen,
  };
}

export class EditSessions {
  private edits = new Map<string, EditSession>();
  private closing = new Map<string, Promise<EditEntry | null>>();
  private shuttingDown = false;
  private recoveredManifest: EditManifest | null = null;
  private loadingManifest: Promise<EditManifest> | null = null;
  private manifestQueue: Promise<void> = Promise.resolve();
  private readonly options: () => EditSessionsOptions;

  constructor(
    private sessions: SessionManager,
    private notify: (event: EditEvent) => void,
    options: EditSessionsOptions | (() => EditSessionsOptions) = {},
    private onRecovered: (notice: RecoveredEditsNotice | null) => void = () => {},
  ) {
    this.options = typeof options === "function" ? options : () => options;
  }

  private get saveDebounceMs(): number {
    return this.options().saveDebounceMs ?? DEFAULT_SAVE_DEBOUNCE_MS;
  }

  private get pollIntervalMs(): number {
    return this.options().pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  }

  private get uploadTimeoutMs(): number {
    return this.options().uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  }

  private get dataRoot(): string {
    return app.getPath("userData");
  }

  private get editedRoot(): string {
    return join(this.dataRoot, EDITED_FILES_DIR);
  }

  private get cleanupRoot(): string {
    return join(this.dataRoot, CLEANUP_DIR);
  }

  private manifestPath(): string {
    return join(this.dataRoot, MANIFEST_FILE);
  }

  private folderPathOf(entry: Pick<EditEntry, "folder">): string {
    return join(this.editedRoot, ...entry.folder.split("/"));
  }

  private insideDepth(root: string, candidate: string, depth: number): boolean {
    const rel = relative(root, candidate);
    if (!rel || isAbsolute(rel)) return false;
    const parts = rel.split(sep);
    return parts.length === depth && parts.every((part) => part !== "" && part !== "." && part !== "..");
  }

  private async realPathOf(path: string): Promise<string | null> {
    return fs.realpath(path).catch(() => null);
  }

  private async statOf(path: string): Promise<EditStat | null> {
    const stat = await fs.stat(path, { bigint: true }).catch(() => null);
    return stat && stat.isFile() ? { size: Number(stat.size), mtimeNs: stat.mtimeNs.toString() } : null;
  }

  /** Stop debounce/poll timers and refuse uploads before a close/quit pass. */
  beginShutdown(): void {
    this.shuttingDown = true;
    for (const edit of this.edits.values()) {
      edit.abort?.abort();
      if (edit.saveTimer) {
        clearTimeout(edit.saveTimer);
        edit.saveTimer = null;
      }
      if (edit.pollTimer) {
        clearTimeout(edit.pollTimer);
        edit.pollTimer = null;
      }
    }
  }

  /** Allow uploads again after a window close settled without quitting. */
  endShutdown(): void {
    this.shuttingDown = false;
  }

  /** Download and open; returns the local document path. */
  async open(sessionId: string, remotePath: string): Promise<string> {
    const existing = [...this.edits.values()].find((e) => e.sessionId === sessionId && e.remotePath === remotePath);
    if (existing) {
      await shell.openPath(existing.localPath);
      return existing.localPath;
    }

    const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
    if (!plainName(name)) throw new Error("Remote file has no usable name");
    const host = this.sessions.host?.(sessionId) || "unknown";
    const id = randomUUID();
    let folder = "";
    let folderPath = "";
    let createdFolder = false;
    const localPath = (): string => join(folderPath, name);
    let remoteMode = 0;
    let pendingSize = 0;
    let pendingMtimeMs = 0;
    let stagedPath = "";
    const endpoint = makeEndpoint(this.sessions, { kind: "sftp", sessionId });

    try {
      // Load before the folder exists so a launch pass cannot see this open's
      // empty reservation as an unknown leftover and remove it.
      await this.loadManifest();
      ({ folder, folderPath } = await this.createFolder(host, remotePath));
      createdFolder = true;
      // The entry follows the reservation immediately so a launch reconcile
      // can tell Crane's own folder from an editor's work.
      await this.updateManifest((manifest) => {
        manifest.items.push({ id, folder, fileName: name, host, remotePath, baseline: null, kept: false, seen: false });
      });
      const stat = await endpoint.statOrNull(remotePath);
      if (!stat) throw new Error("Remote file not found");
      remoteMode = stat.mode;
      // Download privately: Edited Files only ever receives a complete file.
      await fs.mkdir(this.cleanupRoot, { recursive: true });
      stagedPath = join(this.cleanupRoot, `${id}${DOWNLOAD_SUFFIX}`);
      const src = await endpoint.createReadStream(remotePath);
      const meter = countingHash();
      await pipeline(src, meter.transform, createWriteStream(stagedPath));
      const streamed = meter.digest();
      const stagedStat = await fs.stat(stagedPath, { bigint: true }).catch(() => null);
      if (!stagedStat || !stagedStat.isFile() || Number(stagedStat.size) !== streamed.size) {
        throw new Error("Download did not finish");
      }
      const baseline: EditBaseline = {
        size: streamed.size,
        mtimeNs: stagedStat.mtimeNs.toString(),
        hash: streamed.hash,
      };
      await this.updateManifest((manifest) => {
        const item = manifest.items.find((candidate) => candidate.id === id);
        if (item) item.baseline = baseline;
      });
      // No await between the shutdown check, the publish and registration. A
      // link never replaces an existing path, so a file that appeared in the
      // folder during the download survives and this open fails instead.
      if (this.shuttingDown) throw new Error("Crane is shutting down");
      linkSync(stagedPath, localPath());
      try {
        unlinkSync(stagedPath);
      } catch {
        // Not fatal: the launch sweep removes a leftover staged file.
      }
      stagedPath = "";
      const localStat = statSync(localPath());
      pendingSize = localStat.size;
      pendingMtimeMs = localStat.mtimeMs;
    } catch (err) {
      endpoint.dispose();
      await this.updateManifest((manifest) => {
        manifest.items = manifest.items.filter((item) => item.id !== id);
      }).catch((cleanupErr) => log("edit open", `could not remove the entry: ${(cleanupErr as Error).message}`));
      if (stagedPath) await fs.rm(stagedPath, { force: true }).catch(() => {});
      if (folderPath && createdFolder) {
        await fs.rmdir(folderPath).catch(() => {});
        await fs.rmdir(dirname(folderPath)).catch(() => {});
      }
      throw err;
    }

    const edit: EditSession = {
      id,
      sessionId,
      host,
      remotePath,
      fileName: name,
      localPath: localPath(),
      folderPath,
      remoteMode,
      endpoint,
      uploading: false,
      dirty: false,
      closed: false,
      revision: 0,
      uploadedRevision: 0,
      pollTimer: null,
      saveTimer: null,
      pendingSize,
      pendingMtimeMs,
      abort: null,
      uploadWaiters: [],
    };
    this.edits.set(edit.localPath, edit);

    // Polling from our own baseline survives editors that write via rename.
    edit.pollTimer = setTimeout(() => void this.poll(edit), this.pollIntervalMs);

    const openErr = await shell.openPath(edit.localPath);
    if (openErr) {
      await this.close(edit.localPath);
      throw new Error(openErr);
    }
    return edit.localPath;
  }

  /** Reserve a folder by creating it, retrying on EEXIST; the entry follows immediately. */
  private async createFolder(host: string, remotePath: string): Promise<{ folder: string; folderPath: string }> {
    const server = safeSegment(host);
    const serverDir = join(this.editedRoot, server);
    await fs.mkdir(serverDir, { recursive: true });
    const base = `${safeFileName(remotePath)} ${folderTimestamp(new Date())}`;
    for (let suffix = 1; suffix <= 1000; suffix += 1) {
      const name = suffix === 1 ? base : `${base} ${suffix}`;
      const folderPath = join(serverDir, name);
      try {
        await fs.mkdir(folderPath);
        return { folder: `${server}/${name}`, folderPath };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
    }
    throw new Error("Could not choose a folder for the edit");
  }

  private async poll(edit: EditSession): Promise<void> {
    if (edit.closed) return;
    try {
      const stat = await fs.stat(edit.localPath);
      const changed = stat.mtimeMs !== edit.pendingMtimeMs || stat.size !== edit.pendingSize;
      if (changed && stat.mtimeMs > 0) this.scheduleUpload(edit, stat.size, stat.mtimeMs);
    } catch {
      // An editor may temporarily remove the path while replacing the file.
    } finally {
      if (!edit.closed && !this.shuttingDown) edit.pollTimer = setTimeout(() => void this.poll(edit), this.pollIntervalMs);
    }
  }

  private scheduleUpload(edit: EditSession, size: number, mtimeMs: number): void {
    if (edit.closed || this.shuttingDown) return;
    edit.pendingSize = size;
    edit.pendingMtimeMs = mtimeMs;
    edit.revision += 1;
    if (edit.saveTimer) clearTimeout(edit.saveTimer);
    edit.saveTimer = setTimeout(() => {
      edit.saveTimer = null;
      void this.uploadIfSettled(edit);
    }, this.saveDebounceMs);
  }

  private async uploadIfSettled(edit: EditSession): Promise<void> {
    if (edit.closed || this.shuttingDown) return;
    let stat;
    try {
      stat = await fs.stat(edit.localPath);
    } catch {
      return;
    }
    if (stat.size !== edit.pendingSize || stat.mtimeMs !== edit.pendingMtimeMs) {
      this.scheduleUpload(edit, stat.size, stat.mtimeMs);
      return;
    }
    await this.upload(edit);
  }

  private async upload(edit: EditSession): Promise<void> {
    if (edit.closed || this.shuttingDown) return;
    if (edit.uploading) {
      edit.dirty = true;
      return;
    }
    edit.uploading = true;
    const revision = edit.revision;
    const remoteDir = edit.remotePath.slice(0, edit.remotePath.lastIndexOf("/") + 1);
    const partPath = `${remoteDir}.crane-${randomUUID()}${PART_SUFFIX}`;
    const abort = new AbortController();
    edit.abort = abort;
    let stallTimer: NodeJS.Timeout | undefined;
    const before = await this.statOf(edit.localPath);
    try {
      // Race the pipeline as well as aborting it: a dead channel may never
      // settle even after the signal is aborted.
      const stalled = new Promise<never>((_, reject) => {
        stallTimer = setTimeout(() => {
          abort.abort();
          reject(Object.assign(new Error("Edit upload timed out"), { code: "ETIMEDOUT" }));
        }, this.uploadTimeoutMs);
      });
      const streamed = await Promise.race([this.streamUpload(edit, partPath, abort.signal), stalled]);
      if (edit.closed || abort.signal.aborted) throw new Error("Upload canceled");
      await edit.endpoint.setMeta(partPath, { mtimeMs: Date.now(), mode: edit.remoteMode });
      if (edit.closed || abort.signal.aborted) throw new Error("Upload canceled");
      // The commit may replace the server copy with bytes this file no longer
      // holds. Clear the baseline first so a mismatch stays kept.
      await this.setBaseline(edit.id, null);
      if (edit.closed || abort.signal.aborted) throw new Error("Upload canceled");
      await edit.endpoint.renameReplacing(partPath, edit.remotePath, { signal: abort.signal });
      // The rename may already have landed when the abort raced it. Treat the
      // result as unknown and keep the folder rather than claiming the save
      // was uploaded.
      if (edit.closed || abort.signal.aborted) throw new Error("Upload commit outcome unknown");
      if (before) {
        await this.recordCommittedBaseline(edit, before, streamed).catch((err) => {
          log("edit upload", `could not record the baseline for ${edit.remotePath}: ${(err as Error).message}`);
        });
      }
      edit.uploadedRevision = Math.max(edit.uploadedRevision, revision);
      this.notify({ kind: "uploaded", remotePath: edit.remotePath, localPath: edit.localPath });
    } catch (err) {
      await edit.endpoint.removeFile(partPath).catch(() => {});
      if (!edit.closed) {
        this.notify({
          kind: "error",
          remotePath: edit.remotePath,
          localPath: edit.localPath,
          message: (err as Error).message,
        });
      }
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      edit.abort = null;
      edit.uploading = false;
      for (const wake of edit.uploadWaiters.splice(0)) wake();
      if (edit.dirty && !edit.closed) {
        edit.dirty = false;
        this.scheduleUpload(edit, edit.pendingSize, edit.pendingMtimeMs);
      }
    }
  }

  /**
   * Advance the baseline only when the local file did not change during the
   * upload and its bytes still equal the bytes that were streamed.
   */
  private async recordCommittedBaseline(
    edit: EditSession,
    before: EditStat,
    streamed: { size: number; hash: string },
  ): Promise<void> {
    const stat = await this.statOf(edit.localPath);
    if (!stat || stat.size !== before.size || stat.mtimeNs !== before.mtimeNs) return;
    if (stat.size !== streamed.size) return;
    const hash = await sha256File(edit.localPath);
    if (!hash || hash !== streamed.hash) return;
    await this.setBaseline(edit.id, { size: stat.size, mtimeNs: stat.mtimeNs, hash });
  }

  private async setBaseline(id: string, baseline: EditBaseline | null): Promise<void> {
    await this.updateManifest((manifest) => {
      const item = manifest.items.find((candidate) => candidate.id === id);
      if (item) item.baseline = baseline;
    });
  }

  private async streamUpload(
    edit: EditSession,
    partPath: string,
    signal: AbortSignal,
  ): Promise<{ size: number; hash: string }> {
    const { size } = await fs.stat(edit.localPath);
    this.options().beforeUploadRead?.(edit.localPath);
    const src = createReadStream(edit.localPath);
    const dst = await edit.endpoint.createWriteStream(partPath, edit.remoteMode, { signal, size });
    const meter = countingHash();
    await pipeline(src, meter.transform, dst, { signal });
    return meter.digest();
  }

  /** Edited files whose latest local save has not reached the server yet. */
  pendingCount(): number {
    return [...this.edits.values()].filter((edit) => !edit.closed && edit.revision > edit.uploadedRevision).length;
  }

  /**
   * Close one editor. Pending content is never uploaded: abort first, wait a
   * bounded time, then mark the folder kept. Nothing is copied or deleted.
   */
  async close(localPath: string): Promise<EditEntry | null> {
    const existing = this.closing.get(localPath);
    if (existing) return existing;
    const edit = this.edits.get(localPath);
    if (!edit || edit.closed) return null;
    // Detach synchronously, before the first await, so a concurrent
    // closeSession/closeAll cannot start a second finalize for this edit.
    edit.closed = true;
    this.edits.delete(localPath);
    const promise = this.finalizeClose(edit).finally(() => this.closing.delete(localPath));
    this.closing.set(localPath, promise);
    return promise;
  }

  private async finalizeClose(edit: EditSession): Promise<EditEntry | null> {
    if (edit.pollTimer) clearTimeout(edit.pollTimer);
    if (edit.saveTimer) {
      clearTimeout(edit.saveTimer);
      edit.saveTimer = null;
    }
    edit.abort?.abort();
    // A rename that was already sent cannot be recalled. Waiting for the
    // tracked upload lets it settle before endpoint disposal, so its catch can
    // still remove the staged part; a rename slower than this bound outlives
    // the endpoint. The staged file is never renamed after the abort check.
    await this.waitForUpload(edit, ABORT_WAIT_MS);

    const unsaved = await this.hasUnconfirmedContent(edit);
    let kept: EditEntry | null = null;
    if (unsaved) kept = await this.markKept(edit);
    edit.endpoint.dispose();
    if (unsaved) log("edit close", `kept ${edit.localPath} because its upload did not finish`);
    return kept;
  }

  private async markKept(edit: EditSession): Promise<EditEntry | null> {
    let kept: EditEntry | null = null;
    try {
      await this.updateManifest((manifest) => {
        const item = manifest.items.find((candidate) => candidate.id === edit.id);
        if (item) {
          item.kept = true;
          kept = { ...item };
        }
      });
    } catch (err) {
      log("edit close", `could not mark ${edit.localPath} as kept: ${(err as Error).message}`);
    }
    return kept;
  }

  private async waitForUpload(edit: EditSession, timeoutMs: number): Promise<void> {
    if (!edit.uploading) return;
    await Promise.race([
      new Promise<void>((resolve) => edit.uploadWaiters.push(resolve)),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  }

  private async hasUnconfirmedContent(edit: EditSession): Promise<boolean> {
    if (edit.revision > edit.uploadedRevision || edit.dirty || edit.saveTimer !== null) return true;
    // The poll may not have seen a save yet. Compare with the downloaded baseline.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const stat = await fs.stat(edit.localPath);
        return stat.size !== edit.pendingSize || stat.mtimeMs !== edit.pendingMtimeMs;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    // Could not verify: keep the folder rather than deleting it.
    return true;
  }

  private loadManifest(): Promise<EditManifest> {
    if (this.recoveredManifest) return Promise.resolve(this.recoveredManifest);
    this.loadingManifest ??= this.reconcileManifest().finally(() => {
      this.loadingManifest = null;
    });
    return this.loadingManifest;
  }

  private async writeManifestFile(manifest: EditManifest): Promise<void> {
    await fs.mkdir(this.dataRoot, { recursive: true });
    const path = this.manifestPath();
    const temporary = `${path}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await fs.rename(temporary, path);
  }

  private async withManifestLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const previous = this.manifestQueue;
    let release!: () => void;
    this.manifestQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async updateManifest(fn: (manifest: EditManifest) => void | Promise<void>): Promise<void> {
    const manifest = await this.loadManifest();
    await this.withManifestLock(async () => {
      await fn(manifest);
      await this.writeManifestFile(manifest);
    });
  }

  private async readManifest(): Promise<EditManifest> {
    await this.manifestQueue;
    return this.loadManifest();
  }

  private async moveCorruptManifest(): Promise<void> {
    const backup = join(this.dataRoot, `edit-sessions.corrupt-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    try {
      await fs.rename(this.manifestPath(), backup);
      log("edit recovery", `moved unreadable manifest to ${backup}`);
    } catch (err) {
      log("edit recovery", `could not move unreadable manifest: ${(err as Error).message}`);
    }
  }

  /**
   * One launch pass: the manifest is the source of truth and the folders hold
   * the user's documents. Only a folder proven clean is moved to Edit Cleanup
   * and deleted; everything else is kept and surfaced.
   */
  private async reconcileManifest(): Promise<EditManifest> {
    const manifest: EditManifest = { version: 1, items: [] };
    try {
      const raw = await fs.readFile(this.manifestPath(), "utf8");
      const parsed = JSON.parse(raw) as { items?: unknown };
      if (!parsed || !Array.isArray(parsed.items)) throw new Error("invalid manifest");
      manifest.items = parsed.items.map((item) => parseEntry(item)).filter((item): item is EditEntry => item !== null);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") await this.moveCorruptManifest();
    }

    await fs.mkdir(this.editedRoot, { recursive: true }).catch(() => {});
    const editedRoot = await this.realPathOf(this.editedRoot);
    const cleanupRoot = await this.scannableCleanupRoot();
    await this.removeStagingLeftovers(cleanupRoot);
    await this.restoreCleanupLeftovers(manifest, cleanupRoot);

    const survivors: EditEntry[] = [];
    for (const entry of manifest.items) {
      if (await this.reconcileEntry(entry, editedRoot)) survivors.push(entry);
    }
    manifest.items = survivors;
    await this.scanUnknownFolders(manifest);

    await this.withManifestLock(() =>
      this.writeManifestFile(manifest).catch((err) => {
        log("edit recovery", `could not rewrite manifest: ${(err as Error).message}`);
      }),
    );
    this.recoveredManifest = manifest;
    return manifest;
  }

  /** The real Edit Cleanup directory inside userData, or null when it is a symlink or elsewhere. */
  private async scannableCleanupRoot(): Promise<string | null> {
    const rootStat = await fs.lstat(this.cleanupRoot).catch(() => null);
    if (!rootStat?.isDirectory()) return null;
    const dataRoot = await this.realPathOf(this.dataRoot);
    const cleanupRoot = await this.realPathOf(this.cleanupRoot);
    if (!dataRoot || !cleanupRoot || !this.insideDepth(dataRoot, cleanupRoot, 1)) return null;
    return cleanupRoot;
  }

  /** Interrupted downloads are private and never opened; drop them before the folder pass. */
  private async removeStagingLeftovers(cleanupRoot: string | null): Promise<void> {
    if (!cleanupRoot) return;
    const entries = await fs.readdir(cleanupRoot, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const id = entry.name.endsWith(DOWNLOAD_SUFFIX) ? entry.name.slice(0, -DOWNLOAD_SUFFIX.length) : "";
      if (!ID_PATTERN.test(id)) continue;
      const path = join(cleanupRoot, entry.name);
      const stat = await fs.lstat(path).catch(() => null);
      if (!stat?.isFile()) continue;
      await fs.rm(path, { force: true }).catch(() => {});
    }
  }

  /** Put crash leftovers back under Edited Files so the normal pass classifies them. */
  private async restoreCleanupLeftovers(manifest: EditManifest, cleanupRoot: string | null): Promise<void> {
    if (!cleanupRoot) return;
    const leftovers = await fs.readdir(cleanupRoot, { withFileTypes: true }).catch(() => []);
    for (const leftover of leftovers) {
      if (!ID_PATTERN.test(leftover.name)) continue;
      const quarantine = join(cleanupRoot, leftover.name);
      const stat = await fs.lstat(quarantine).catch(() => null);
      if (!stat?.isDirectory()) continue;
      const entry = manifest.items.find((item) => item.id === leftover.name);
      const segments = entry ? folderSegments(entry.folder) : null;
      const server = segments?.[0] ?? UNKNOWN_SERVER;
      const name = segments?.[1] ?? leftover.name;
      await fs.mkdir(join(this.editedRoot, server), { recursive: true }).catch(() => {});
      const destination = await this.freeName(server, name);
      const moved = await fs.rename(quarantine, join(this.editedRoot, server, destination)).then(
        () => true,
        (err) => {
          log("edit recovery", `could not restore ${quarantine}: ${(err as Error).message}`);
          return false;
        },
      );
      if (moved && entry) entry.folder = `${server}/${destination}`;
    }
  }

  /** Names plus the baseline's size and mtime; the re-check hashes the bytes. */
  private async untouched(folderPath: string, entry: EditEntry): Promise<boolean> {
    const names = await fs.readdir(folderPath).catch(() => null);
    if (!names) return false;
    if (names.some((name) => name !== entry.fileName && name !== OS_JUNK_FILE)) return false;
    const documentStat = await fs.lstat(join(folderPath, entry.fileName), { bigint: true }).catch(() => null);
    if (!documentStat || !documentStat.isFile() || !entry.baseline) return false;
    return Number(documentStat.size) === entry.baseline.size && documentStat.mtimeNs.toString() === entry.baseline.mtimeNs;
  }

  /** Remove a folder only when empty; `junk` allows `.DS_Store` first for tracked entries. */
  private async removeEmptyFolder(path: string, junk = false): Promise<boolean> {
    if (junk) await fs.rm(join(path, OS_JUNK_FILE), { force: true }).catch(() => {});
    return fs.rmdir(path).then(
      () => true,
      () => false,
    );
  }

  private async reconcileEntry(entry: EditEntry, editedRoot: string | null): Promise<boolean> {
    const folderPath = this.folderPathOf(entry);
    const folderStat = await fs.lstat(folderPath).catch((err: NodeJS.ErrnoException) => err);
    if (folderStat instanceof Error) return folderStat.code !== "ENOENT";
    if (!folderStat.isDirectory() || !editedRoot) return true;
    const realFolder = await this.realPathOf(folderPath);
    if (!realFolder || !this.insideDepth(editedRoot, realFolder, 2)) return true;

    const names = await fs.readdir(folderPath).catch(() => null);
    if (!names) return true;
    if (names.length === 0) return !(await this.removeEmptyFolder(folderPath));
    // Sticky: a surfaced folder is the user's from now on and is never deleted.
    // A null baseline is an interrupted download that may have been edited in
    // place, so it is kept too.
    if (entry.kept || !entry.baseline) {
      entry.kept = true;
      return true;
    }
    if (!(await this.untouched(folderPath, entry))) {
      entry.kept = true;
      return true;
    }

    // The folder holds exactly the unchanged download. Move it out of the
    // editor's reach first, then check again before deleting anything.
    await this.options().beforeQuarantine?.(folderPath);
    await fs.mkdir(this.cleanupRoot, { recursive: true });
    const quarantine = join(this.cleanupRoot, entry.id);
    const moved = await fs.rename(folderPath, quarantine).then(
      () => true,
      (err) => {
        log("edit recovery", `could not move ${folderPath} for cleanup: ${(err as Error).message}`);
        return false;
      },
    );
    if (!moved) {
      if (!(await fs.lstat(folderPath).catch(() => null))) return false;
      entry.kept = true;
      return true;
    }
    const identity = await this.recheckQuarantine(quarantine, entry);
    if (identity && (await this.deleteQuarantined(quarantine, entry, identity))) return false;
    await this.restoreQuarantined(entry, quarantine);
    return true;
  }

  /**
   * Re-check after the atomic rename from one open handle: the document must be
   * the same inode before and after hashing and still match the baseline.
   */
  private async recheckQuarantine(quarantine: string, entry: EditEntry): Promise<FileIdentity | null> {
    if (entry.kept || !entry.baseline) return null;
    const cleanupRoot = await this.realPathOf(this.cleanupRoot);
    const realQuarantine = await this.realPathOf(quarantine);
    if (!cleanupRoot || !realQuarantine || !this.insideDepth(cleanupRoot, realQuarantine, 1)) return null;
    const names = await fs.readdir(quarantine).catch(() => null);
    if (!names || names.some((name) => name !== entry.fileName && name !== OS_JUNK_FILE)) return null;
    const documentPath = join(quarantine, entry.fileName);
    let handle: FileHandle | null = null;
    try {
      handle = await fs.open(documentPath, "r");
      const before = await handle.stat({ bigint: true });
      if (!before.isFile()) return null;
      const hash = createHash("sha256");
      await pipeline(handle.createReadStream({ autoClose: false }), hash);
      await this.options().afterQuarantineHash?.(documentPath);
      const after = await handle.stat({ bigint: true });
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      ) {
        return null;
      }
      const current: EditBaseline = {
        size: Number(after.size),
        mtimeNs: after.mtimeNs.toString(),
        hash: hash.digest("hex"),
      };
      return sameBaseline(entry.baseline, current) ? { dev: after.dev, ino: after.ino } : null;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  private async deleteQuarantined(quarantine: string, entry: EditEntry, identity: FileIdentity): Promise<boolean> {
    const documentPath = join(quarantine, entry.fileName);
    await this.options().beforeQuarantineDelete?.(documentPath);
    const current = await fs.lstat(documentPath, { bigint: true }).catch(() => null);
    if (!current || current.dev !== identity.dev || current.ino !== identity.ino) return false;
    await fs.rm(documentPath, { force: true }).catch(() => {});
    return this.removeEmptyFolder(quarantine, true);
  }

  /** Put a folder whose re-check failed back under Edited Files, marked kept. */
  private async restoreQuarantined(entry: EditEntry, quarantine: string): Promise<void> {
    const segments = folderSegments(entry.folder);
    if (!segments) {
      entry.kept = true;
      return;
    }
    const [server, name] = segments;
    await fs.mkdir(join(this.editedRoot, server), { recursive: true }).catch(() => {});
    const destination = await this.freeName(server, name);
    const moved = await fs.rename(quarantine, join(this.editedRoot, server, destination)).then(
      () => true,
      (err) => {
        log("edit recovery", `could not restore ${quarantine}: ${(err as Error).message}`);
        return false;
      },
    );
    if (moved) entry.folder = `${server}/${destination}`;
    entry.kept = true;
  }

  /** A free folder name within the filename byte budget, suffixed on collision. */
  private async freeName(server: string, name: string): Promise<string> {
    const directory = join(this.editedRoot, server);
    for (let suffix = 1; suffix <= 99; suffix += 1) {
      const marker = suffix === 1 ? "" : ` (${suffix})`;
      const candidate = `${truncateBytes(name, MAX_FILE_NAME_BYTES - Buffer.byteLength(marker))}${marker}`;
      if (!(await fs.lstat(join(directory, candidate)).catch(() => null))) return candidate;
    }
    const marker = ` (${randomUUID().slice(0, 8)})`;
    return `${truncateBytes(name, MAX_FILE_NAME_BYTES - Buffer.byteLength(marker))}${marker}`;
  }

  /** Folders under Edited Files with no manifest entry: keep and surface them. */
  private async scanUnknownFolders(manifest: EditManifest): Promise<void> {
    const servers = await fs.readdir(this.editedRoot, { withFileTypes: true }).catch(() => []);
    const known = new Set(manifest.items.map((item) => item.folder));
    for (const server of servers) {
      if (!server.isDirectory()) continue;
      const serverPath = join(this.editedRoot, server.name);
      const children = await fs.readdir(serverPath, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (!child.isDirectory()) continue;
        const folder = `${server.name}/${child.name}`;
        if (known.has(folder)) continue;
        const folderPath = join(serverPath, child.name);
        const names = await fs.readdir(folderPath).catch(() => null);
        if (!names) continue;
        if (names.length === 0) {
          // Only a truly empty folder is removed here; a document named
          // `.DS_Store` is a user file, not junk.
          await this.removeEmptyFolder(folderPath);
          continue;
        }
        const fileName = await this.documentNameFor(folderPath, child.name, names);
        manifest.items.push({
          id: randomUUID(),
          folder,
          fileName,
          host: server.name,
          remotePath: fileName,
          baseline: null,
          kept: true,
          seen: false,
        });
        known.add(folder);
      }
    }
  }

  /** Prefer the one regular file in the folder; fall back to the folder name. */
  private async documentNameFor(folderPath: string, folderName: string, names: string[]): Promise<string> {
    const candidates = names.filter((name) => name !== OS_JUNK_FILE && plainName(name));
    if (candidates.length === 1) {
      const stat = await fs.lstat(join(folderPath, candidates[0]!)).catch(() => null);
      if (stat?.isFile()) return candidates[0]!;
    }
    return plainName(folderName) ? folderName : "unknown";
  }

  async recoveredNotice(): Promise<RecoveredEditsNotice | null> {
    const manifest = await this.readManifest();
    const unseen = manifest.items.filter((item) => item.kept && !item.seen);
    if (unseen.length === 0) return null;
    return { count: unseen.length, folder: this.editedRoot, ids: unseen.map((item) => item.id) };
  }

  async dismissRecovered(ids: string[]): Promise<void> {
    const selected = new Set(ids);
    if (selected.size === 0) return;
    // Dismiss hides the notice only. Only the user deletes kept folders.
    await this.updateManifest((manifest) => {
      for (const item of manifest.items) {
        if (selected.has(item.id)) item.seen = true;
      }
    });
  }

  async revealRecovered(): Promise<void> {
    await fs.mkdir(this.editedRoot, { recursive: true });
    const failure = await shell.openPath(this.editedRoot);
    if (failure) throw new Error(failure);
  }

  async closeSession(sessionId: string): Promise<EditEntry[]> {
    const paths = [...this.edits.values()].filter((e) => e.sessionId === sessionId).map((e) => e.localPath);
    const results = await Promise.all(paths.map((localPath) => this.close(localPath)));
    const kept = results.filter((entry): entry is EditEntry => entry !== null);
    if (kept.length > 0) this.onRecovered(await this.recoveredNotice());
    return kept;
  }

  async closeAll(): Promise<EditEntry[]> {
    // Disconnect events may already have started closing sessions. Await those
    // promises too, or Quit can exit before their manifest write lands.
    const results = await Promise.all([
      ...this.closing.values(),
      ...[...this.edits.keys()].map((localPath) => this.close(localPath)),
    ]);
    const kept = results.filter((entry): entry is EditEntry => entry !== null);
    if (kept.length > 0) this.onRecovered(await this.recoveredNotice());
    return kept;
  }
}
