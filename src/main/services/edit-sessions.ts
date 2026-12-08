import { type TransferEndpoint, makeEndpoint } from "./transfer/transfer-endpoint";
import { app, shell } from "electron";
import { createReadStream, createWriteStream, promises as fs } from "fs";
import { dirname, isAbsolute, join, relative, sep } from "path";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import type { RecoveredEditsNotice } from "@shared/edit/edit.types";
import type { SessionManager } from "./sftp/session-manager";
import { log } from "./logger";
import { pipeline } from "stream/promises";
import { randomUUID } from "crypto";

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

export interface EditSessionsOptions {
  saveDebounceMs?: number;
  pollIntervalMs?: number;
  uploadTimeoutMs?: number;
  /** Test seam: runs after a folder is classified as clean and before it moves to Edit Cleanup. */
  beforeQuarantine?: (folderPath: string) => void | Promise<void>;
}

interface EditBaseline {
  size: number;
  mtimeNs: string;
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

const FOLDER_TIMESTAMP_PATTERN = /^(.*) \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}(?: \d+)?$/;

function documentNameFromFolder(folderName: string): string {
  return FOLDER_TIMESTAMP_PATTERN.exec(folderName)?.[1] || folderName;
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
  return left.size === right.size && left.mtimeNs === right.mtimeNs;
}

function parseEntry(value: unknown): EditEntry | null {
  if (!value || typeof value !== "object") return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || item.id.length === 0) return null;
  if (typeof item.folder !== "string") return null;
  const segments = folderSegments(item.folder);
  if (!segments) return null;
  if (typeof item.fileName !== "string" || !plainName(item.fileName)) return null;
  if (typeof item.host !== "string" || typeof item.remotePath !== "string") return null;
  if (typeof item.kept !== "boolean" || typeof item.seen !== "boolean") return null;
  let baseline: EditBaseline | null = null;
  if (item.baseline !== null) {
    if (!item.baseline || typeof item.baseline !== "object") return null;
    const candidate = item.baseline as { size?: unknown; mtimeNs?: unknown };
    if (typeof candidate.size !== "number" || !Number.isFinite(candidate.size) || candidate.size < 0) return null;
    if (typeof candidate.mtimeNs !== "string" || !/^\d+$/.test(candidate.mtimeNs)) return null;
    baseline = { size: candidate.size, mtimeNs: candidate.mtimeNs };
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
  private reservedFolders = new Set<string>();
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

  private async statBaseline(path: string): Promise<EditBaseline | null> {
    const stat = await fs.stat(path, { bigint: true }).catch(() => null);
    return stat ? { size: Number(stat.size), mtimeNs: stat.mtimeNs.toString() } : null;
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
    let localStat: { size: number; mtimeMs: number } | null = null;
    let remoteMode = 0;
    const endpoint = makeEndpoint(this.sessions, { kind: "sftp", sessionId });

    try {
      folder = await this.reserveFolder(host, remotePath);
      folderPath = join(this.editedRoot, ...folder.split("/"));
      // Write the entry before the download so a launch reconcile can tell
      // Crane's own unfinished folder from an editor's work.
      await this.updateManifest((manifest) => {
        manifest.items.push({
          id,
          folder,
          fileName: name,
          host,
          remotePath,
          baseline: null,
          kept: false,
          seen: false,
        });
      });
      await fs.mkdir(dirname(folderPath), { recursive: true });
      await fs.mkdir(folderPath);
      createdFolder = true;
      const stat = await endpoint.statOrNull(remotePath);
      if (!stat) throw new Error("Remote file not found");
      remoteMode = stat.mode;
      const src = await endpoint.createReadStream(remotePath);
      await pipeline(src, createWriteStream(localPath()));
      localStat = await fs.stat(localPath());
      const baseline = await this.statBaseline(localPath());
      if (!baseline) throw new Error("Could not read the downloaded file");
      await this.updateManifest((manifest) => {
        const item = manifest.items.find((candidate) => candidate.id === id);
        if (item) item.baseline = baseline;
      });
    } catch (err) {
      endpoint.dispose();
      await this.updateManifest((manifest) => {
        manifest.items = manifest.items.filter((item) => item.id !== id);
      }).catch((cleanupErr) => log("edit open", `could not remove the entry: ${(cleanupErr as Error).message}`));
      if (folderPath && createdFolder) await this.removeOwnFolder(folderPath, localPath());
      throw err;
    } finally {
      if (folder) this.reservedFolders.delete(folder);
    }
    if (!localStat) throw new Error("Download did not finish");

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
      pendingSize: localStat.size,
      pendingMtimeMs: localStat.mtimeMs,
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

  /** Reserve a folder name synchronously; the manifest entry follows immediately. */
  private async reserveFolder(host: string, remotePath: string): Promise<string> {
    const server = safeSegment(host);
    const base = `${safeFileName(remotePath)} ${folderTimestamp(new Date())}`;
    for (let suffix = 1; suffix <= 1000; suffix += 1) {
      const name = suffix === 1 ? base : `${base} ${suffix}`;
      const folder = `${server}/${name}`;
      if (this.reservedFolders.has(folder)) continue;
      const exists = await fs.lstat(join(this.editedRoot, server, name)).catch(() => null);
      if (!exists) {
        this.reservedFolders.add(folder);
        return folder;
      }
    }
    throw new Error("Could not choose a folder for the edit");
  }

  /** Remove only Crane's own document and an empty folder, never recursively. */
  private async removeOwnFolder(folderPath: string, localPath: string): Promise<void> {
    await fs.rm(localPath, { force: true }).catch(() => {});
    await fs.rmdir(folderPath).catch(() => {});
    await fs.rmdir(dirname(folderPath)).catch(() => {});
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
    const before = await this.statBaseline(edit.localPath);
    try {
      // Race the pipeline as well as aborting it: a dead channel may never
      // settle even after the signal is aborted.
      const stalled = new Promise<never>((_, reject) => {
        stallTimer = setTimeout(() => {
          abort.abort();
          reject(Object.assign(new Error("Edit upload timed out"), { code: "ETIMEDOUT" }));
        }, this.uploadTimeoutMs);
      });
      await Promise.race([this.streamUpload(edit, partPath, abort.signal), stalled]);
      if (edit.closed || abort.signal.aborted) throw new Error("Upload canceled");
      await edit.endpoint.setMeta(partPath, { mtimeMs: Date.now(), mode: edit.remoteMode });
      if (edit.closed || abort.signal.aborted) throw new Error("Upload canceled");
      await edit.endpoint.renameReplacing(partPath, edit.remotePath, { signal: abort.signal });
      // The rename may already have landed when the abort raced it. Treat the
      // result as unknown and keep the folder rather than claiming the save
      // was uploaded.
      if (edit.closed || abort.signal.aborted) throw new Error("Upload commit outcome unknown");
      if (before) {
        await this.recordCommittedBaseline(edit, before).catch((err) => {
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
   * Advance the baseline only when the file did not change during the upload.
   * A stat that differs leaves the old baseline, so the next launch keeps it.
   */
  private async recordCommittedBaseline(edit: EditSession, before: EditBaseline): Promise<void> {
    const after = await this.statBaseline(edit.localPath);
    if (!after || !sameBaseline(before, after)) return;
    await this.updateManifest((manifest) => {
      const item = manifest.items.find((candidate) => candidate.id === edit.id);
      if (item) item.baseline = after;
    });
  }

  private async streamUpload(edit: EditSession, partPath: string, signal: AbortSignal): Promise<void> {
    const { size } = await fs.stat(edit.localPath);
    const src = createReadStream(edit.localPath);
    const dst = await edit.endpoint.createWriteStream(partPath, edit.remoteMode, { signal, size });
    await pipeline(src, dst, { signal });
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

  private parseManifest(raw: string): { items: EditEntry[]; dropped: number } | null {
    try {
      const parsed = JSON.parse(raw) as { version?: unknown; items?: unknown };
      if (!parsed || !Array.isArray(parsed.items)) return null;
      const items = parsed.items.map((item) => parseEntry(item)).filter((item): item is EditEntry => item !== null);
      return { items, dropped: parsed.items.length - items.length };
    } catch {
      return null;
    }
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
    let needsWrite = false;
    let raw: string | null = null;
    try {
      raw = await fs.readFile(this.manifestPath(), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        needsWrite = true;
        await this.moveCorruptManifest();
      }
    }
    if (raw !== null) {
      const parsed = this.parseManifest(raw);
      if (parsed) {
        manifest.items = parsed.items;
        if (parsed.dropped > 0) needsWrite = true;
      } else {
        needsWrite = true;
        await this.moveCorruptManifest();
      }
    }

    await fs.mkdir(this.editedRoot, { recursive: true }).catch(() => {});
    const editedRoot = await this.realPathOf(this.editedRoot);
    if (await this.resolveCleanupLeftovers(manifest, editedRoot)) needsWrite = true;

    const survivors: EditEntry[] = [];
    for (const entry of manifest.items) {
      const outcome = await this.reconcileEntry(entry, editedRoot);
      if (outcome === "drop") {
        needsWrite = true;
      } else {
        survivors.push(entry);
        if (outcome === "kept") needsWrite = true;
      }
    }
    manifest.items = survivors;

    if (await this.scanUnknownFolders(manifest, editedRoot)) needsWrite = true;

    await this.withManifestLock(async () => {
      if (needsWrite) {
        await this.writeManifestFile(manifest).catch((err) => {
          log("edit recovery", `could not rewrite manifest: ${(err as Error).message}`);
        });
      }
      this.recoveredManifest = manifest;
    });
    return manifest;
  }

  private markEntryKept(entry: EditEntry): "kept" | "keep" {
    if (entry.kept) return "keep";
    entry.kept = true;
    return "kept";
  }

  private async reconcileEntry(entry: EditEntry, editedRoot: string | null): Promise<"drop" | "keep" | "kept"> {
    const folderPath = this.folderPathOf(entry);
    const folderStat = await fs.lstat(folderPath).catch((err: NodeJS.ErrnoException) => err);
    if (folderStat instanceof Error) {
      return folderStat.code === "ENOENT" ? "drop" : "keep";
    }
    if (!folderStat.isDirectory() || folderStat.isSymbolicLink()) return "keep";
    if (!editedRoot) return "keep";
    const realFolder = await this.realPathOf(folderPath);
    if (!realFolder || !this.insideDepth(editedRoot, realFolder, 2)) return "keep";

    const names = await fs.readdir(folderPath).catch(() => null);
    if (!names) return "keep";
    if (names.length === 0) {
      return (await fs
        .rmdir(folderPath)
        .then(() => true)
        .catch(() => false))
        ? "drop"
        : "keep";
    }

    const documentPath = join(folderPath, entry.fileName);
    const documentStat = await fs.lstat(documentPath).catch(() => null);
    const extraFiles = names.filter((name) => name !== entry.fileName && name !== OS_JUNK_FILE);
    if (!documentStat || !documentStat.isFile() || documentStat.isSymbolicLink()) {
      if (extraFiles.length > 0) return this.markEntryKept(entry);
      if (names.includes(OS_JUNK_FILE)) await fs.rm(join(folderPath, OS_JUNK_FILE), { force: true }).catch(() => {});
      return (await fs
        .rmdir(folderPath)
        .then(() => true)
        .catch(() => false))
        ? "drop"
        : this.markEntryKept(entry);
    }
    if (extraFiles.length > 0) return this.markEntryKept(entry);
    // Sticky: a surfaced folder is the user's from now on and is never deleted.
    if (entry.kept) return "keep";

    if (entry.baseline === null) {
      // Crane's own download that never reached an editor: remove that one file.
      await fs.rm(documentPath, { force: true }).catch(() => {});
      if (names.includes(OS_JUNK_FILE)) await fs.rm(join(folderPath, OS_JUNK_FILE), { force: true }).catch(() => {});
      return (await fs
        .rmdir(folderPath)
        .then(() => true)
        .catch(() => false))
        ? "drop"
        : this.markEntryKept(entry);
    }

    const current = await this.statBaseline(documentPath);
    if (!current || !sameBaseline(entry.baseline, current)) return this.markEntryKept(entry);

    // The folder holds exactly the unchanged download. Move it out of the
    // editor's reach first, then check again before deleting anything.
    await this.options().beforeQuarantine?.(folderPath);
    await fs.mkdir(this.cleanupRoot, { recursive: true });
    const quarantine = await this.quarantinePath(entry.id);
    const moved = await fs.rename(folderPath, quarantine).then(
      () => true,
      (err) => {
        log("edit recovery", `could not move ${folderPath} for cleanup: ${(err as Error).message}`);
        return false;
      },
    );
    if (!moved) {
      return (await fs.lstat(folderPath).catch(() => null)) ? this.markEntryKept(entry) : "drop";
    }
    if (await this.recheckQuarantine(quarantine, entry)) {
      return (await this.deleteQuarantined(quarantine, entry)) ? "drop" : this.markEntryKept(entry);
    }
    await this.restoreQuarantined(entry, quarantine);
    entry.kept = true;
    return "kept";
  }

  private async quarantinePath(id: string): Promise<string> {
    const base = join(this.cleanupRoot, id);
    if (!(await fs.lstat(base).catch(() => null))) return base;
    return `${base}-${randomUUID()}`;
  }

  /** Re-check after the atomic rename: only the document, still unchanged. */
  private async recheckQuarantine(quarantine: string, entry: EditEntry): Promise<boolean> {
    const cleanupRoot = await this.realPathOf(this.cleanupRoot);
    const realQuarantine = await this.realPathOf(quarantine);
    if (!cleanupRoot || !realQuarantine || !this.insideDepth(cleanupRoot, realQuarantine, 1)) return false;
    const names = await fs.readdir(quarantine).catch(() => null);
    if (!names) return false;
    if (names.some((name) => name !== entry.fileName && name !== OS_JUNK_FILE)) return false;
    const documentPath = join(quarantine, entry.fileName);
    const documentStat = await fs.lstat(documentPath).catch(() => null);
    if (!documentStat || !documentStat.isFile() || documentStat.isSymbolicLink()) return false;
    const current = await this.statBaseline(documentPath);
    return !!current && !!entry.baseline && sameBaseline(entry.baseline, current);
  }

  private async deleteQuarantined(quarantine: string, entry: EditEntry): Promise<boolean> {
    await fs.rm(join(quarantine, entry.fileName), { force: true }).catch(() => {});
    await fs.rm(join(quarantine, OS_JUNK_FILE), { force: true }).catch(() => {});
    return fs.rmdir(quarantine).then(
      () => true,
      (err) => {
        log("edit recovery", `could not remove ${quarantine}: ${(err as Error).message}`);
        return false;
      },
    );
  }

  /** Put a folder whose re-check failed back under Edited Files, marked kept. */
  private async restoreQuarantined(entry: EditEntry, quarantine: string): Promise<void> {
    const segments = folderSegments(entry.folder);
    if (!segments) return;
    const available = await this.availableDestination(segments[0], segments[1]);
    const destination = available ?? (await this.uniqueDestination(segments[0], segments[1]));
    const folder = `${segments[0]}/${destination}`;
    await fs.mkdir(join(this.editedRoot, segments[0]), { recursive: true }).catch(() => {});
    const restored = await fs.rename(quarantine, join(this.editedRoot, segments[0], destination)).then(
      () => true,
      (err) => {
        log("edit recovery", `could not restore ${quarantine}: ${(err as Error).message}`);
        return false;
      },
    );
    if (restored) entry.folder = folder;
    entry.kept = true;
  }

  private async availableDestination(server: string, name: string): Promise<string | null> {
    const exists = await fs.lstat(join(this.editedRoot, server, name)).catch(() => null);
    return exists ? null : name;
  }

  private async uniqueDestination(server: string, name: string): Promise<string> {
    const directory = join(this.editedRoot, server);
    for (let suffix = 1; ; suffix += 1) {
      const candidate = suffix === 1 ? `${name} (kept)` : `${name} (kept ${suffix})`;
      const exists = await fs.lstat(join(directory, candidate)).catch(() => null);
      if (!exists) return candidate;
      if (suffix > 1000) return `${name} (kept ${randomUUID()})`;
    }
  }

  /** Crash leftovers in Edit Cleanup: delete a proven-clean folder or put it back. */
  private async resolveCleanupLeftovers(manifest: EditManifest, editedRoot: string | null): Promise<boolean> {
    const leftovers = await fs.readdir(this.cleanupRoot, { withFileTypes: true }).catch(() => []);
    if (leftovers.length === 0) return false;
    let changed = false;
    for (const leftover of leftovers) {
      if (!leftover.isDirectory()) continue;
      const quarantine = join(this.cleanupRoot, leftover.name);
      const entry = manifest.items.find((item) => item.id === leftover.name);
      if (entry) {
        if (await this.recheckQuarantine(quarantine, entry)) {
          if (await this.deleteQuarantined(quarantine, entry)) {
            manifest.items = manifest.items.filter((item) => item !== entry);
            changed = true;
          }
        } else {
          await this.restoreQuarantined(entry, quarantine);
          changed = true;
        }
        continue;
      }
      if (!editedRoot) continue;
      changed = (await this.adoptCleanupLeftover(manifest, leftover.name, quarantine)) || changed;
    }
    return changed;
  }

  /** Without a manifest entry nothing can be proven clean, so keep it. */
  private async adoptCleanupLeftover(manifest: EditManifest, name: string, quarantine: string): Promise<boolean> {
    const names = await fs.readdir(quarantine).catch(() => null);
    if (!names) return false;
    if (names.length === 0 || (names.length === 1 && names[0] === OS_JUNK_FILE)) {
      await fs.rm(join(quarantine, OS_JUNK_FILE), { force: true }).catch(() => {});
      return fs
        .rmdir(quarantine)
        .then(() => true)
        .catch(() => false);
    }
    const fileName = (await this.documentNameFor(quarantine, name, names)) || name;
    if (!plainName(fileName)) return false;
    const folderName = safeSegment(name);
    const available = await this.availableDestination(UNKNOWN_SERVER, folderName);
    const destination = available ?? (await this.uniqueDestination(UNKNOWN_SERVER, folderName));
    await fs.mkdir(join(this.editedRoot, UNKNOWN_SERVER), { recursive: true }).catch(() => {});
    const moved = await fs.rename(quarantine, join(this.editedRoot, UNKNOWN_SERVER, destination)).then(
      () => true,
      (err) => {
        log("edit recovery", `could not keep ${quarantine}: ${(err as Error).message}`);
        return false;
      },
    );
    if (!moved) return false;
    manifest.items.push({
      id: randomUUID(),
      folder: `${UNKNOWN_SERVER}/${destination}`,
      fileName,
      host: UNKNOWN_SERVER,
      remotePath: fileName,
      baseline: null,
      kept: true,
      seen: false,
    });
    return true;
  }

  /** Folders under Edited Files with no manifest entry: crash leftovers. */
  private async scanUnknownFolders(manifest: EditManifest, editedRoot: string | null): Promise<boolean> {
    if (!editedRoot) return false;
    const servers = await fs.readdir(this.editedRoot, { withFileTypes: true }).catch(() => []);
    const known = new Set(manifest.items.map((item) => item.folder));
    let changed = false;
    for (const server of servers) {
      if (!server.isDirectory() || server.isSymbolicLink()) continue;
      const serverPath = join(this.editedRoot, server.name);
      const realServer = await this.realPathOf(serverPath);
      if (!realServer || !this.insideDepth(editedRoot, realServer, 1)) continue;
      const children = await fs.readdir(serverPath, { withFileTypes: true }).catch(() => []);
      for (const child of children) {
        if (!child.isDirectory() || child.isSymbolicLink()) continue;
        const folder = `${server.name}/${child.name}`;
        if (known.has(folder)) continue;
        const folderPath = join(serverPath, child.name);
        const realFolder = await this.realPathOf(folderPath);
        if (!realFolder || !this.insideDepth(editedRoot, realFolder, 2)) continue;
        const names = await fs.readdir(folderPath).catch(() => null);
        if (!names) continue;
        if (names.length === 0 || (names.length === 1 && names[0] === OS_JUNK_FILE)) {
          await fs.rm(join(folderPath, OS_JUNK_FILE), { force: true }).catch(() => {});
          await fs.rmdir(folderPath).catch(() => {});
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
        changed = true;
      }
    }
    return changed;
  }

  /** Prefer the one regular file in the folder; fall back to the folder name. */
  private async documentNameFor(folderPath: string, folderName: string, names: string[]): Promise<string> {
    const candidates = names.filter((name) => name !== OS_JUNK_FILE && plainName(name));
    if (candidates.length === 1) {
      const stat = await fs.lstat(join(folderPath, candidates[0]!)).catch(() => null);
      if (stat?.isFile() && !stat.isSymbolicLink()) return candidates[0]!;
    }
    const parsed = documentNameFromFolder(folderName);
    return plainName(parsed) ? parsed : folderName;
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
