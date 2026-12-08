import { type TransferEndpoint, makeEndpoint } from "./transfer/transfer-endpoint";
import { app, shell } from "electron";
import { createReadStream, createWriteStream, promises as fs, constants as fsConstants } from "fs";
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
const FILE_STABLE_QUIET_MS = 500;
const FILE_STABLE_TIMEOUT_MS = 2_000;
/** Leave room for the timestamp and suffix in a 255-byte path component. */
const MAX_RECOVERY_FILE_BYTES = 200;

export interface EditSessionsOptions {
  saveDebounceMs?: number;
  pollIntervalMs?: number;
  uploadTimeoutMs?: number;
  /** Test seam; production keeps the 2 s window and 500 ms quiet tail. */
  stableTimeoutMs?: number;
  stableQuietMs?: number;
}

interface RecoveredEditEntry {
  id: string;
  server: string;
  remotePath: string;
  recoveredAt: string;
  fileName: string;
  recoveryPath: string;
  seen: boolean;
  /** Temp editor path retained because the source never stabilized. */
  sourcePath?: string;
}

interface RecoveredManifest {
  version: 1;
  items: RecoveredEditEntry[];
}

interface EditSession {
  sessionId: string;
  host: string;
  remotePath: string;
  localPath: string;
  workingDir: string;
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

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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
  if (Buffer.byteLength(safe) <= MAX_RECOVERY_FILE_BYTES) return safe;
  const dot = safe.lastIndexOf(".");
  const extension = dot > 0 && safe.length - dot <= 16 ? safe.slice(dot) : "";
  const stem = extension ? safe.slice(0, dot) : safe;
  const truncated = truncateBytes(stem, MAX_RECOVERY_FILE_BYTES - Buffer.byteLength(extension));
  return truncated ? `${truncated}${extension}` : truncateBytes(safe, MAX_RECOVERY_FILE_BYTES) || "unknown";
}

function recoveryTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

const RECOVERY_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-(?:\d+-)?(.+)$/;

function recoveryFileName(fileName: string): string {
  return RECOVERY_FILE_PATTERN.exec(fileName)?.[1] ?? fileName;
}

export class EditSessions {
  private edits = new Map<string, EditSession>();
  private closing = new Map<string, Promise<RecoveredEditEntry | null>>();
  private shuttingDown = false;
  private recoveredManifest: RecoveredManifest | null = null;
  private loadingManifest: Promise<RecoveredManifest> | null = null;
  private pendingRecovery = new Map<string, number>();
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

  private get stableTimeoutMs(): number {
    return this.options().stableTimeoutMs ?? FILE_STABLE_TIMEOUT_MS;
  }

  private get stableQuietMs(): number {
    return this.options().stableQuietMs ?? FILE_STABLE_QUIET_MS;
  }

  private get recoveryRoot(): string {
    return join(app.getPath("userData"), "Recovered Edits");
  }

  /** Editor working files live here so the OS does not purge them between launches. */
  private get workingRoot(): string {
    return join(app.getPath("userData"), "Edit Sessions");
  }

  /** Count reservations so a losing collision attempt cannot clear the winner. */
  private reserveRecovery(path: string): void {
    this.pendingRecovery.set(path, (this.pendingRecovery.get(path) ?? 0) + 1);
  }

  private releaseRecovery(path: string): void {
    const count = (this.pendingRecovery.get(path) ?? 1) - 1;
    if (count > 0) this.pendingRecovery.set(path, count);
    else this.pendingRecovery.delete(path);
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

  /** Download and open; returns the local temp path. */
  async open(sessionId: string, remotePath: string): Promise<string> {
    const existing = [...this.edits.values()].find((e) => e.sessionId === sessionId && e.remotePath === remotePath);
    if (existing) {
      await shell.openPath(existing.localPath);
      return existing.localPath;
    }

    const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
    const workingDir = join(this.workingRoot, randomUUID());
    const localPath = join(workingDir, name);
    const host = this.sessions.host?.(sessionId) || "unknown";

    const endpoint = makeEndpoint(this.sessions, { kind: "sftp", sessionId });
    let stat;
    let localStat;
    try {
      await fs.mkdir(workingDir, { recursive: true });
      stat = await endpoint.statOrNull(remotePath);
      if (!stat) throw new Error("Remote file not found");
      const src = await endpoint.createReadStream(remotePath);
      await pipeline(src, createWriteStream(localPath));
      localStat = await fs.stat(localPath);
    } catch (err) {
      endpoint.dispose();
      await fs.rm(workingDir, { recursive: true, force: true });
      throw err;
    }

    const edit: EditSession = {
      sessionId,
      host,
      remotePath,
      localPath,
      workingDir,
      remoteMode: stat.mode,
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
    this.edits.set(localPath, edit);

    // watchFile initializes its baseline asynchronously and can miss an immediate save.
    // Polling from our own baseline also survives editors that write via rename.
    edit.pollTimer = setTimeout(() => void this.poll(edit), this.pollIntervalMs);

    const openErr = await shell.openPath(localPath);
    if (openErr) {
      await this.close(localPath);
      throw new Error(openErr);
    }
    return localPath;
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
      // result as unknown and keep the recovery copy rather than claiming the
      // save was uploaded.
      if (edit.closed || abort.signal.aborted) throw new Error("Upload commit outcome unknown");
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
   * bounded time, then copy the latest stable local content to Recovered Edits.
   */
  async close(localPath: string): Promise<RecoveredEditEntry | null> {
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

  private async finalizeClose(edit: EditSession): Promise<RecoveredEditEntry | null> {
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
    let recovered: RecoveredEditEntry | null = null;
    if (unsaved) {
      // Keep the full deadline even when the file looks quiet: an editor can
      // pause longer than the quiet tail and write again after the copy.
      await this.waitForStableFile(edit.localPath, this.stableTimeoutMs);
      recovered = await this.copyToRecovery(edit);
      if (!recovered) log("edit close", `could not recover edit; kept working copy at ${edit.localPath}`);
    }

    edit.endpoint.dispose();

    // A file with unsent edits is the editor's source of truth. Keep its
    // working folder until the next launch reconciles the final content into
    // Recovered Edits; only untouched sessions lose their folder at close.
    if (!unsaved) {
      await fs.rm(edit.workingDir, { recursive: true, force: true }).catch((err) => {
        log("edit close", `could not remove working edit folder ${edit.workingDir}: ${(err as Error).message}`);
      });
    } else if (!recovered) {
      log("edit close", `kept unrecovered working edit at ${edit.localPath}`);
    }
    return recovered;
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
        await delay(50);
      }
    }
    // Could not verify: keep whatever is there rather than deleting it.
    return true;
  }

  /**
   * Watch the editor's write for the whole deadline. Returning as soon as a
   * short quiet window opens treats a paused editor as finished and can copy
   * half a save; only a quiet tail at the deadline counts as stable.
   */
  private async waitForStableFile(path: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let previous: { size: number; mtimeMs: number } | null = null;
    let stableSince = 0;
    while (Date.now() < deadline) {
      const stat = await fs.stat(path).catch(() => null);
      if (!stat) {
        previous = null;
        stableSince = 0;
      } else if (!previous || stat.size !== previous.size || stat.mtimeMs !== previous.mtimeMs) {
        previous = { size: stat.size, mtimeMs: stat.mtimeMs };
        stableSince = Date.now();
      }
      await delay(50);
    }
    return previous !== null && Date.now() - stableSince >= this.stableQuietMs;
  }

  /**
   * Write a copy and its working-source link without touching the manifest.
   * The reservation stays held until the caller records the entry, so a
   * concurrent reconcile cannot mistake the new copy for an orphan.
   */
  private async createRecoveryFiles(input: {
    host: string;
    remotePath: string;
    localPath: string;
    workingDir: string;
  }): Promise<{ entry: RecoveredEditEntry; release: () => void } | null> {
    const recoveredAt = new Date();
    const server = safeSegment(input.host);
    const dir = join(this.recoveryRoot, server);
    const fileName = safeFileName(input.remotePath);
    const base = `${recoveryTimestamp(recoveredAt)}-${fileName}`;
    try {
      await fs.mkdir(dir, { recursive: true });
      for (let suffix = 1; ; suffix += 1) {
        const name = suffix === 1 ? base : `${recoveryTimestamp(recoveredAt)}-${suffix}-${fileName}`;
        const destination = join(dir, name);
        this.reserveRecovery(destination);
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          this.releaseRecovery(destination);
        };
        try {
          await fs.copyFile(input.localPath, destination, fsConstants.COPYFILE_EXCL);
        } catch (err) {
          release();
          // Exclusive create is the collision check: two edits with the same
          // name in the same millisecond must not overwrite one another.
          if ((err as NodeJS.ErrnoException).code === "EEXIST" && suffix < 1000) continue;
          throw err;
        }
        const entry: RecoveredEditEntry = {
          id: randomUUID(),
          server: input.host,
          remotePath: input.remotePath,
          recoveredAt: recoveredAt.toISOString(),
          fileName: name,
          recoveryPath: destination,
          seen: false,
          sourcePath: input.localPath,
        };
        await fs.symlink(input.workingDir, `${destination}.source`, "dir").catch((err) => {
          log("edit recovery", `could not link working source ${input.workingDir}: ${(err as Error).message}`);
        });
        log("edit recovery", `kept ${input.remotePath} at ${destination}`);
        return { entry, release };
      }
    } catch (err) {
      log("edit recovery", `failed for ${input.remotePath}: ${(err as Error).message}`);
      return null;
    }
  }

  private async copyToRecovery(edit: EditSession): Promise<RecoveredEditEntry | null> {
    const created = await this.createRecoveryFiles({
      host: edit.host,
      remotePath: edit.remotePath,
      localPath: edit.localPath,
      workingDir: edit.workingDir,
    });
    if (!created) return null;
    try {
      await this.updateManifest((manifest) => {
        manifest.items.push(created.entry);
      });
      return created.entry;
    } catch (err) {
      log("edit recovery", `could not record ${edit.remotePath}: ${(err as Error).message}`);
      return null;
    } finally {
      created.release();
    }
  }

  private manifestPath(): string {
    return join(this.recoveryRoot, "manifest.json");
  }

  private loadManifest(): Promise<RecoveredManifest> {
    if (this.recoveredManifest) return Promise.resolve(this.recoveredManifest);
    this.loadingManifest ??= this.reconcileManifest().finally(() => {
      this.loadingManifest = null;
    });
    return this.loadingManifest;
  }

  private inside(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
  }

  private async canonicalPath(path: string): Promise<string | null> {
    return fs.realpath(path).catch(() => null);
  }

  /** Containment on real paths, so a symlinked parent cannot step outside. */
  private async isContained(root: string, candidate: string): Promise<boolean> {
    const [realRoot, realCandidate] = await Promise.all([this.canonicalPath(root), this.canonicalPath(candidate)]);
    return realRoot !== null && realCandidate !== null && this.inside(realRoot, realCandidate);
  }

  /** A real child directory of Edit Sessions, with no nesting or symlink escape. */
  private async sessionDirectory(path: string): Promise<string | null> {
    const realRoot = await this.canonicalPath(this.workingRoot);
    const realDir = await this.canonicalPath(path);
    if (!realRoot || !realDir) return null;
    const rel = relative(realRoot, realDir);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes(sep)) return null;
    return realDir;
  }

  /** The retained editor file, only when it sits directly in a real session directory. */
  private async sessionSource(entry: RecoveredEditEntry): Promise<{ file: string; dir: string } | null> {
    if (!entry.sourcePath) return null;
    const stat = await fs.lstat(entry.sourcePath).catch(() => null);
    if (stat?.isFile() !== true) return null;
    const dir = await this.sessionDirectory(dirname(entry.sourcePath));
    if (!dir) return null;
    const file = await this.canonicalPath(entry.sourcePath);
    if (!file || dirname(file) !== dir) return null;
    return { file, dir };
  }

  private async copyStableSource(entry: RecoveredEditEntry, source: string): Promise<boolean> {
    // Keep the temporary in the same directory but short: the recovery file
    // name may already be 200 bytes, and a longer suffix hits ENAMETOOLONG.
    const temporary = join(dirname(entry.recoveryPath), `.reconcile-${randomUUID()}`);
    try {
      await fs.copyFile(source, temporary, fsConstants.COPYFILE_EXCL);
      await fs.rename(temporary, entry.recoveryPath);
      return true;
    } catch (err) {
      await fs.rm(temporary, { force: true }).catch(() => {});
      log("edit recovery", `could not refresh ${entry.recoveryPath}: ${(err as Error).message}`);
      return false;
    }
  }

  /**
   * Refresh the copy from the retained source only after the file has held
   * still for the quiet tail. Reconcile never removes the working file, its
   * folder or the link; only Dismiss does.
   */
  private async refreshRecoveryFromSource(entry: RecoveredEditEntry): Promise<boolean> {
    const source = await this.sessionSource(entry);
    if (!source) {
      if (!entry.sourcePath) return false;
      delete entry.sourcePath;
      await fs.rm(`${entry.recoveryPath}.source`, { force: true }).catch(() => {});
      return true;
    }
    if (!(await this.waitForStableFile(source.file, this.stableTimeoutMs))) return false;
    return this.copyStableSource(entry, source.file);
  }

  /** Dismiss is the user's cleanup: final copy only when the source is stable. */
  private async finalizeDismissedSource(entry: RecoveredEditEntry): Promise<void> {
    const source = await this.sessionSource(entry);
    if (!source) {
      delete entry.sourcePath;
      await fs.rm(`${entry.recoveryPath}.source`, { force: true }).catch(() => {});
      return;
    }
    if (!(await this.waitForStableFile(source.file, this.stableTimeoutMs))) return;
    if (!(await this.copyStableSource(entry, source.file))) return;
    try {
      await fs.rm(source.file, { force: true });
      await fs.rmdir(source.dir);
      await fs.rm(`${entry.recoveryPath}.source`, { force: true });
      delete entry.sourcePath;
    } catch (err) {
      log("edit recovery", `could not remove working source ${source.file}: ${(err as Error).message}`);
    }
  }

  /** The user deleted the recovery copy, so its retained working folder goes too. */
  private async removeMissingRecoverySource(entry: RecoveredEditEntry): Promise<void> {
    const linkPath = `${entry.recoveryPath}.source`;
    const source = await this.sessionSource(entry);
    if (source) {
      await fs.rm(source.file, { force: true }).catch(() => {});
      await fs.rmdir(source.dir).catch(() => {});
    } else {
      const linkTarget = await fs.readlink(linkPath).catch(() => null);
      if (linkTarget) {
        const target = isAbsolute(linkTarget) ? linkTarget : join(dirname(entry.recoveryPath), linkTarget);
        const dir = await this.sessionDirectory(target);
        if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    await fs.rm(linkPath, { force: true }).catch(() => {});
  }

  private async reconcileManifest(): Promise<RecoveredManifest> {
    const manifest: RecoveredManifest = { version: 1, items: [] };
    let needsWrite = false;
    try {
      const raw = await fs.readFile(this.manifestPath(), "utf8");
      const parsed = JSON.parse(raw) as Partial<RecoveredManifest>;
      manifest.items = Array.isArray(parsed.items)
        ? parsed.items.filter((item): item is RecoveredEditEntry => {
            return (
              !!item &&
              typeof item.id === "string" &&
              typeof item.server === "string" &&
              typeof item.remotePath === "string" &&
              typeof item.recoveredAt === "string" &&
              typeof item.fileName === "string" &&
              typeof item.recoveryPath === "string" &&
              typeof item.seen === "boolean" &&
              (item.sourcePath === undefined || typeof item.sourcePath === "string")
            );
          })
        : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log("edit recovery", `could not read manifest: ${(err as Error).message}`);
        const corrupt = join(this.recoveryRoot, `manifest.corrupt-${recoveryTimestamp(new Date())}.json`);
        try {
          await fs.rename(this.manifestPath(), corrupt);
          log("edit recovery", `moved unreadable manifest to ${corrupt}`);
        } catch (renameErr) {
          log("edit recovery", `could not move unreadable manifest: ${(renameErr as Error).message}`);
        }
        needsWrite = true;
      }
    }

    const existing: RecoveredEditEntry[] = [];
    for (const item of manifest.items) {
      if (!this.inside(this.recoveryRoot, item.recoveryPath)) {
        needsWrite = true;
        continue;
      }
      const stat = await fs.lstat(item.recoveryPath).catch(() => null);
      if (!stat) {
        // The user removed the visible copy. Drop the entry and its retained
        // working folder rather than leaving a catalog row that hides it.
        await this.removeMissingRecoverySource(item);
        needsWrite = true;
        continue;
      }
      if (!stat.isFile() || !(await this.isContained(this.recoveryRoot, item.recoveryPath))) {
        needsWrite = true;
        continue;
      }
      // A dismissed entry is the user's copy now; never refresh over it.
      if (!item.seen && (await this.refreshRecoveryFromSource(item))) needsWrite = true;
      existing.push(item);
    }

    const known = new Set(existing.map((item) => item.recoveryPath));
    const orphans = await this.scanRecoveryEntries(known);
    for (const orphan of orphans) {
      if (await this.refreshRecoveryFromSource(orphan)) needsWrite = true;
      existing.push(orphan);
      needsWrite = true;
    }

    const referenced = new Set<string>();
    for (const item of existing) {
      if (!item.sourcePath) continue;
      referenced.add(dirname(item.sourcePath));
      const dir = await this.sessionDirectory(dirname(item.sourcePath));
      if (dir) referenced.add(dir);
    }
    for (const edit of this.edits.values()) {
      referenced.add(edit.workingDir);
      const dir = await this.sessionDirectory(edit.workingDir);
      if (dir) referenced.add(dir);
    }
    for (const localPath of this.closing.keys()) {
      referenced.add(dirname(localPath));
      const dir = await this.sessionDirectory(dirname(localPath));
      if (dir) referenced.add(dir);
    }
    for (const adopted of await this.adoptWorkingSessions(referenced)) {
      existing.push(adopted);
      needsWrite = true;
    }

    manifest.items = existing;
    if (needsWrite) {
      await this.writeManifestFile(manifest).catch((err) => {
        log("edit recovery", `could not rewrite manifest: ${(err as Error).message}`);
      });
    }
    // Publish only after this pass owns the write, so another update cannot
    // race the same manifest.json.tmp path.
    this.recoveredManifest = manifest;
    return manifest;
  }

  /** Recovery files on disk that the manifest does not list. */
  private async scanRecoveryEntries(known: Set<string>): Promise<RecoveredEditEntry[]> {
    let servers;
    try {
      servers = await fs.readdir(this.recoveryRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const added: RecoveredEditEntry[] = [];
    for (const serverEntry of servers) {
      if (!serverEntry.isDirectory()) continue;
      const dir = join(this.recoveryRoot, serverEntry.name);
      let files;
      try {
        files = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || !RECOVERY_FILE_PATTERN.test(file.name)) continue;
        const recoveryPath = join(dir, file.name);
        if (known.has(recoveryPath) || this.pendingRecovery.has(recoveryPath)) continue;
        const stat = await fs.stat(recoveryPath).catch(() => null);
        if (!stat) continue;
        const linkPath = `${recoveryPath}.source`;
        const linkTarget = await fs.readlink(linkPath).catch(() => null);
        let sourcePath: string | undefined;
        if (linkTarget) {
          const target = isAbsolute(linkTarget) ? linkTarget : join(dir, linkTarget);
          const sessionDir = await this.sessionDirectory(target);
          if (sessionDir) {
            const contents = await fs.readdir(sessionDir, { withFileTypes: true }).catch(() => []);
            const candidates = contents.filter((entry) => entry.isFile());
            const candidate =
              candidates.length === 1 ? join(sessionDir, candidates[0]!.name) : join(sessionDir, recoveryFileName(file.name));
            const realCandidate = await this.canonicalPath(candidate);
            if (realCandidate && dirname(realCandidate) === sessionDir) sourcePath = realCandidate;
          }
        }
        if (!sourcePath && linkTarget) await fs.rm(linkPath, { force: true }).catch(() => {});
        added.push({
          id: randomUUID(),
          server: serverEntry.name,
          remotePath: recoveryFileName(file.name),
          recoveredAt: stat.mtime.toISOString(),
          fileName: file.name,
          recoveryPath,
          seen: false,
          ...(sourcePath ? { sourcePath } : {}),
        });
        known.add(recoveryPath);
      }
    }
    return added;
  }

  /**
   * Adopt Edit Sessions folders no manifest entry references: a crash or a
   * failed close leaves the editor's file behind, and the user should see it.
   */
  private async adoptWorkingSessions(referenced: Set<string>): Promise<RecoveredEditEntry[]> {
    let sessions;
    try {
      sessions = await fs.readdir(this.workingRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const added: RecoveredEditEntry[] = [];
    for (const session of sessions) {
      if (!session.isDirectory()) continue;
      const path = join(this.workingRoot, session.name);
      const dir = await this.sessionDirectory(path);
      if (!dir || referenced.has(dir) || referenced.has(path)) continue;
      let contents;
      try {
        contents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      if (contents.length === 0) {
        await fs.rmdir(dir).catch(() => {});
        continue;
      }
      for (const file of contents) {
        if (!file.isFile()) continue;
        const localPath = join(dir, file.name);
        if (!(await this.waitForStableFile(localPath, this.stableTimeoutMs))) continue;
        const created = await this.createRecoveryFiles({
          host: "Unknown server",
          remotePath: file.name,
          localPath,
          workingDir: dir,
        });
        if (!created) continue;
        created.release();
        added.push(created.entry);
      }
    }
    return added;
  }

  private async writeManifestFile(manifest: RecoveredManifest): Promise<void> {
    await fs.mkdir(this.recoveryRoot, { recursive: true });
    const manifestPath = this.manifestPath();
    const temporary = `${manifestPath}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    await fs.rename(temporary, manifestPath);
  }

  private async updateManifest(fn: (manifest: RecoveredManifest) => void | Promise<void>): Promise<void> {
    const previous = this.manifestQueue;
    let release!: () => void;
    this.manifestQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      const manifest = await this.loadManifest();
      await fn(manifest);
      await this.writeManifestFile(manifest);
    } finally {
      release();
    }
  }

  private async readManifest(): Promise<RecoveredManifest> {
    await this.manifestQueue;
    return this.loadManifest();
  }

  async recoveredNotice(): Promise<RecoveredEditsNotice | null> {
    const manifest = await this.readManifest();
    const unseen = manifest.items.filter((item) => !item.seen);
    if (unseen.length === 0) return null;
    return { count: unseen.length, folder: this.recoveryRoot, ids: unseen.map((item) => item.id) };
  }

  async dismissRecovered(ids: string[]): Promise<void> {
    const selected = new Set(ids);
    if (selected.size === 0) return;
    await this.updateManifest(async (manifest) => {
      for (const item of manifest.items) {
        if (!selected.has(item.id)) continue;
        if (!item.seen) await this.finalizeDismissedSource(item);
        item.seen = true;
      }
    });
  }

  async revealRecovered(): Promise<void> {
    await fs.mkdir(this.recoveryRoot, { recursive: true });
    const failure = await shell.openPath(this.recoveryRoot);
    if (failure) throw new Error(failure);
  }

  async closeSession(sessionId: string): Promise<RecoveredEditEntry[]> {
    const paths = [...this.edits.values()].filter((e) => e.sessionId === sessionId).map((e) => e.localPath);
    const results = await Promise.all(paths.map((localPath) => this.close(localPath)));
    const recovered = results.filter((entry): entry is RecoveredEditEntry => entry !== null);
    if (recovered.length > 0) this.onRecovered(await this.recoveredNotice());
    return recovered;
  }

  async closeAll(): Promise<RecoveredEditEntry[]> {
    // Disconnect events may already have started closing sessions. Await those
    // promises too, or Quit can exit before their recovery copy and manifest
    // write land.
    const results = await Promise.all([
      ...this.closing.values(),
      ...[...this.edits.keys()].map((localPath) => this.close(localPath)),
    ]);
    return results.filter((entry): entry is RecoveredEditEntry => entry !== null);
  }
}
