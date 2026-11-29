import { type TransferEndpoint, makeEndpoint } from "./transfer/transfer-endpoint";
import { app, shell } from "electron";
import { createReadStream, createWriteStream, promises as fs } from "fs";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import type { SessionManager } from "./sftp/session-manager";
import { join } from "path";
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

export interface EditSessionsOptions {
  saveDebounceMs?: number;
  pollIntervalMs?: number;
  uploadTimeoutMs?: number;
}

interface EditSession {
  sessionId: string;
  remotePath: string;
  localPath: string;
  tempDir: string;
  remoteMode: number;
  endpoint: TransferEndpoint;
  uploading: boolean;
  dirty: boolean;
  closed: boolean;
  pollTimer: NodeJS.Timeout | null;
  saveTimer: NodeJS.Timeout | null;
  pendingSize: number;
  pendingMtimeMs: number;
  abort: AbortController | null;
}

export class EditSessions {
  private edits = new Map<string, EditSession>();
  private readonly options: () => EditSessionsOptions;

  constructor(
    private sessions: SessionManager,
    private notify: (event: EditEvent) => void,
    options: EditSessionsOptions | (() => EditSessionsOptions) = {},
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

  /** Download and open; returns the local temp path. */
  async open(sessionId: string, remotePath: string): Promise<string> {
    const existing = [...this.edits.values()].find((e) => e.sessionId === sessionId && e.remotePath === remotePath);
    if (existing) {
      await shell.openPath(existing.localPath);
      return existing.localPath;
    }

    const name = remotePath.slice(remotePath.lastIndexOf("/") + 1);
    const tempDir = join(app.getPath("temp"), "crane-edits", randomUUID());
    const localPath = join(tempDir, name);

    const endpoint = makeEndpoint(this.sessions, { kind: "sftp", sessionId });
    let stat;
    let localStat;
    try {
      await fs.mkdir(tempDir, { recursive: true });
      stat = await endpoint.statOrNull(remotePath);
      if (!stat) throw new Error("Remote file not found");
      const src = await endpoint.createReadStream(remotePath);
      await pipeline(src, createWriteStream(localPath));
      localStat = await fs.stat(localPath);
    } catch (err) {
      endpoint.dispose();
      await fs.rm(tempDir, { recursive: true, force: true });
      throw err;
    }

    const edit: EditSession = {
      sessionId,
      remotePath,
      localPath,
      tempDir,
      remoteMode: stat.mode,
      endpoint,
      uploading: false,
      dirty: false,
      closed: false,
      pollTimer: null,
      saveTimer: null,
      pendingSize: localStat.size,
      pendingMtimeMs: localStat.mtimeMs,
      abort: null,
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
      if (!edit.closed) edit.pollTimer = setTimeout(() => void this.poll(edit), this.pollIntervalMs);
    }
  }

  private scheduleUpload(edit: EditSession, size: number, mtimeMs: number): void {
    if (edit.closed) return;
    edit.pendingSize = size;
    edit.pendingMtimeMs = mtimeMs;
    if (edit.saveTimer) clearTimeout(edit.saveTimer);
    edit.saveTimer = setTimeout(() => {
      edit.saveTimer = null;
      void this.uploadIfSettled(edit);
    }, this.saveDebounceMs);
  }

  private async uploadIfSettled(edit: EditSession): Promise<void> {
    if (edit.closed) return;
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
    if (edit.closed) return;
    if (edit.uploading) {
      edit.dirty = true;
      return;
    }
    edit.uploading = true;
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
      await edit.endpoint.setMeta(partPath, { mtimeMs: Date.now(), mode: edit.remoteMode });
      await edit.endpoint.renameReplacing(partPath, edit.remotePath);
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

  /** Stop watching, abort any upload, and remove the local temp copy. */
  async close(localPath: string): Promise<void> {
    const edit = this.edits.get(localPath);
    if (!edit) return;
    edit.closed = true;
    if (edit.pollTimer) clearTimeout(edit.pollTimer);
    if (edit.saveTimer) {
      clearTimeout(edit.saveTimer);
      edit.saveTimer = null;
    }
    edit.abort?.abort();
    edit.endpoint.dispose();
    this.edits.delete(localPath);
    await fs.rm(edit.tempDir, { recursive: true, force: true });
  }

  async closeSession(sessionId: string): Promise<void> {
    const paths = [...this.edits.values()].filter((e) => e.sessionId === sessionId).map((e) => e.localPath);
    await Promise.all(paths.map((localPath) => this.close(localPath)));
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.edits.keys()].map((localPath) => this.close(localPath)));
  }
}
