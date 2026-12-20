import { type FileInfo, FileType, type Client as FtpClient } from "basic-ftp";
import { PassThrough, type Readable, Writable } from "stream";
import {
  createPipelinedReadStream,
  createPipelinedWriteStream,
  pipelinedLeadBytes,
  pipelinedReadLength,
  pipelinedReadWindow,
} from "../sftp/pipelined-streams";
import { createReadStream, createWriteStream, promises as fs, constants as fsConstants } from "fs";
import { ftpTlsMode, isWebDav } from "@shared/sftp/sftp.utils";
import { isDirMode, isSymlinkMode } from "../../utils/file-mode";
import { S3Endpoint } from "../s3/s3-endpoint";
import type { SFTPWrapper } from "ssh2";
import { ScpEndpoint } from "../scp/scp-endpoint";
import type { SessionManager } from "../sftp/session-manager";
import { SmbEndpoint } from "../smb/smb-endpoint";
import { TLSSocket } from "tls";
import { WebDavEndpoint } from "../webdav/webdav-endpoint";
import { transferRateLimiter } from "./transfer-rate-limiter";

export interface EndpointStat {
  size: number;
  mtimeMs: number;
  mode: number;
  isDir: boolean;
  isSymlink: boolean;
  /** Opaque source-stability token (S3 ETag); never treated as a hash. */
  etag?: string;
}

export interface ReadOptions {
  start?: number;
  end?: number;
  signal?: AbortSignal;
  /** Count against the shared speed limit and shrink read-ahead. Copy and verification reads only. */
  paced?: boolean;
  /** Prefer a multiplexed channel (small files) instead of an exclusive channel. */
  shared?: boolean;
}

export interface WriteOptions {
  start?: number;
  /** Bytes this write will deliver; required by endpoints that announce the size first (SCP). */
  size?: number;
  signal?: AbortSignal;
  /** Final mode/mtime to apply to the staged file when the endpoint supports it. */
  meta?: { mtimeMs: number; mode?: number };
  /** Prefer a multiplexed channel (small files) instead of an exclusive channel. */
  shared?: boolean;
}

export interface CopyFileOptions {
  /** Expected file size in bytes (e.g. for SFTP copy-data length). */
  size?: number;
  /** Initial mode for the staging file (e.g. 0o600 when verifying). */
  mode?: number;
  /** Final mode/mtime to apply to the staged file when the endpoint supports it. */
  meta?: { mtimeMs: number; mode?: number };
  signal?: AbortSignal;
}

/** Writable whose destination can report how many bytes it has confirmed. */
export interface TransferWriteStream extends Writable {
  /** Highest contiguous destination-confirmed byte offset, when known. */
  confirmedBytes?(): number;
}

export interface TransferEndpoint {
  /** Supports bounded reads and writing at a confirmed checkpoint. */
  supportsRanges?: boolean;
  /** Supports multiplexing many concurrent metadata ops and small-file transfers over shared channels. */
  supportsMultiplexing?: boolean;
  statOrNull(p: string): Promise<EndpointStat | null>;
  fileVersion?(p: string): Promise<{ size: number; mtimeMs: number; etag?: string }>;
  fileSize?(p: string): Promise<number>;
  /** Names + kinds, for enumeration. */
  listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]>;
  mkdirp(p: string): Promise<void>;
  createReadStream(p: string, options?: ReadOptions): Promise<Readable>;
  createWriteStream(p: string, mode?: number, options?: WriteOptions): Promise<TransferWriteStream>;
  /**
   * Optional same-endpoint server-side or CoW copy into a staging file.
   * Returns true if copied, or false if unsupported so the queue falls back
   * to the streaming pipeline.
   */
  copyFile?(sourcePath: string, destPartPath: string, options?: CopyFileOptions): Promise<boolean>;
  /** True when createWriteStream applies options.meta on close, so no separate setMeta is needed. */
  writesMeta?: boolean;
  setMeta(p: string, meta: { mtimeMs: number; mode?: number }): Promise<void>;
  /** Rename, replacing an existing destination. A signal cancels before issue. */
  renameReplacing(from: string, to: string, options?: { signal?: AbortSignal }): Promise<void>;
  removeFile(p: string): Promise<void>;
  /** Called when the queue is done with this endpoint. */
  dispose(): void;
}

function join(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}
export const joinPath = join;

class LocalEndpoint implements TransferEndpoint {
  supportsRanges = true;

  async statOrNull(p: string): Promise<EndpointStat | null> {
    try {
      const lstat = await fs.lstat(p);
      return {
        size: lstat.size,
        mtimeMs: lstat.mtimeMs,
        mode: lstat.mode,
        isDir: lstat.isDirectory(),
        isSymlink: lstat.isSymbolicLink(),
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    const out: { name: string; stat: EndpointStat }[] = [];
    for (const name of await fs.readdir(dir)) {
      const stat = await this.statOrNull(join(dir, name));
      if (!stat) throw new Error(`Source disappeared: ${join(dir, name)}`);
      out.push({ name, stat });
    }
    return out;
  }

  async mkdirp(p: string): Promise<void> {
    await fs.mkdir(p, { recursive: true });
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    options.signal?.throwIfAborted();
    return createReadStream(p, { ...options, highWaterMark: 256 * 1024 });
  }

  async createWriteStream(p: string, _mode?: number, options: WriteOptions = {}): Promise<TransferWriteStream> {
    options.signal?.throwIfAborted();
    const start = options.start ?? 0;
    const stream = createWriteStream(p, { ...options, flags: start > 0 ? "r+" : "w", mode: 0o600 });
    // fs.WriteStream.bytesWritten counts bytes the OS accepted; polling it gives
    // the queue a destination-confirmed checkpoint without an extra stat.
    return Object.assign(stream, { confirmedBytes: () => start + stream.bytesWritten });
  }

  async copyFile(sourcePath: string, destPartPath: string, options: CopyFileOptions = {}): Promise<boolean> {
    options.signal?.throwIfAborted();
    try {
      await fs.copyFile(sourcePath, destPartPath, fsConstants.COPYFILE_FICLONE_FORCE);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EXDEV" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EINVAL" || code === "ENOSYS") {
        await fs.rm(destPartPath, { force: true }).catch(() => {});
        return false;
      }
      throw err;
    }
    try {
      options.signal?.throwIfAborted();
      await fs.chmod(destPartPath, (options.mode ?? 0o600) & 0o7777);
      options.signal?.throwIfAborted();
    } catch (err) {
      await fs.rm(destPartPath, { force: true }).catch(() => {});
      throw err;
    }
    return true;
  }

  async setMeta(p: string, meta: { mtimeMs: number; mode?: number }): Promise<void> {
    const t = meta.mtimeMs / 1000;
    await fs.utimes(p, t, t);
    if (meta.mode != null) await fs.chmod(p, meta.mode & 0o7777);
  }

  async renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    await fs.rename(from, to);
  }

  async removeFile(p: string): Promise<void> {
    await fs.rm(p, { force: true });
  }

  dispose(): void {
    // Local endpoint holds no resources.
  }
}

const META_TIMEOUT_MS = 20_000;

/**
 * Paced SFTP read streams currently running. Their read-ahead shares one
 * budget, so N downloads together keep the same total lead as one.
 */
let activePacedReads = 0;

/** Test seam: paced reads currently holding a share of the read-ahead. */
export function activePacedReadCount(): number {
  return activePacedReads;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err: NodeJS.ErrnoException = new Error("SFTP request timed out");
      err.code = "ETIMEDOUT";
      reject(err);
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

class SftpEndpoint implements TransferEndpoint {
  supportsRanges = true;
  supportsMultiplexing = true;
  writesMeta = true;
  private knownDirs = new Set<string>();
  private pendingDirs = new Map<string, Promise<void>>();
  private copyDataSupported = true;

  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private acquireChannel(
    shared: boolean,
    signal?: AbortSignal,
  ): Promise<{ sftp: SFTPWrapper; release: (broken?: boolean) => void }> {
    if (shared && typeof this.sessions.acquireSharedTransferChannel === "function") {
      return this.sessions.acquireSharedTransferChannel(this.sessionId, signal);
    }
    return this.sessions.acquireTransferChannel(this.sessionId, signal);
  }

  private async withMeta<T>(fn: (sftp: SFTPWrapper) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const lease = await this.acquireChannel(true, signal);
    try {
      signal?.throwIfAborted();
      const result = await withTimeout(fn(lease.sftp), META_TIMEOUT_MS);
      lease.release();
      return result;
    } catch (err) {
      // A queued lease cancelled before use leaves the channel healthy.
      lease.release((err as Error)?.name === "AbortError" ? false : true);
      throw err;
    }
  }

  statOrNull(p: string): Promise<EndpointStat | null> {
    return this.withMeta(
      (sftp) =>
        new Promise((resolve, reject) => {
          sftp.lstat(p, (err, stats) => {
            if (err) return (err as { code?: number }).code === 2 ? resolve(null) : reject(err);
            resolve({
              size: stats.size ?? 0,
              mtimeMs: (stats.mtime ?? 0) * 1000,
              mode: stats.mode ?? 0,
              isDir: isDirMode(stats.mode),
              isSymlink: isSymlinkMode(stats.mode),
            });
          });
        }),
    );
  }

  listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    return this.withMeta(
      (sftp) =>
        new Promise((resolve, reject) => {
          sftp.readdir(dir, (err, entries) => {
            if (err) return reject(err);
            resolve(
              entries.map((e) => ({
                name: e.filename,
                stat: {
                  size: e.attrs.size ?? 0,
                  mtimeMs: (e.attrs.mtime ?? 0) * 1000,
                  mode: e.attrs.mode ?? 0,
                  isDir: isDirMode(e.attrs.mode),
                  isSymlink: isSymlinkMode(e.attrs.mode),
                },
              })),
            );
          });
        }),
    );
  }

  async mkdirp(p: string): Promise<void> {
    const normalized = p.length > 1 ? p.replace(/\/+$/, "") : p;
    if (this.knownDirs.has(normalized)) return;
    const inflight = this.pendingDirs.get(normalized);
    if (inflight) return inflight;

    const task = (async (): Promise<void> => {
      const parent = normalized.slice(0, normalized.lastIndexOf("/")) || "/";
      if (parent !== normalized && this.knownDirs.has(parent)) {
        // Parent is already confirmed in this job: try MKDIR directly in 1 RTT
        // instead of lstat(child) + lstat(parent) + mkdir(child).
        const outcome = await this.withMeta(
          (sftp) =>
            new Promise<"ok" | "missingParent">((resolve, reject) =>
              sftp.mkdir(normalized, (err) => {
                if (!err) return resolve("ok");
                sftp.lstat(normalized, (statErr, stats) => {
                  if (!statErr) {
                    if (isDirMode(stats.mode)) resolve("ok");
                    else reject(new Error(`Not a directory: ${normalized}`));
                  } else if ((statErr as { code?: number }).code === 2) {
                    resolve("missingParent");
                  } else {
                    reject(err);
                  }
                });
              }),
            ),
        );
        if (outcome === "ok") {
          this.knownDirs.add(normalized);
          return;
        }
        this.knownDirs.delete(parent);
      }

      const st = await this.statOrNull(normalized);
      if (st?.isDir) {
        this.knownDirs.add(normalized);
        return;
      }
      if (st) throw new Error(`Not a directory: ${normalized}`);
      if (parent !== normalized) await this.mkdirp(parent);
      await this.withMeta(
        (sftp) =>
          new Promise<void>((resolve, reject) =>
            sftp.mkdir(normalized, (err) => {
              if (!err) return resolve();
              sftp.stat(normalized, (statErr, stats) => {
                if (!statErr && isDirMode(stats.mode)) resolve();
                else reject(err);
              });
            }),
          ),
      );
      this.knownDirs.add(normalized);
    })();

    this.pendingDirs.set(normalized, task);
    try {
      await task;
    } finally {
      if (this.pendingDirs.get(normalized) === task) this.pendingDirs.delete(normalized);
    }
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    options.signal?.throwIfAborted();
    const lease = await this.acquireChannel(options.shared === true, options.signal);
    // Abort even while OPEN is pending; a dead channel may never call it back.
    const abortOpen = (): void => lease.release(true);
    options.signal?.addEventListener("abort", abortOpen, { once: true });
    try {
      options.signal?.throwIfAborted();
      const paced = options.paced === true;
      const stream = await createPipelinedReadStream(lease.sftp, p, {
        start: options.start,
        end: options.end,
        window: paced ? () => pipelinedReadWindow(transferRateLimiter.rate, activePacedReads) : undefined,
        readLength: paced ? () => pipelinedReadLength(transferRateLimiter.rate, activePacedReads) : undefined,
        leadBytes: paced ? () => pipelinedLeadBytes(transferRateLimiter.rate, activePacedReads) : undefined,
      });
      if (paced) activePacedReads++;
      let released = false;
      const finish = (broken: boolean): void => {
        if (released) return;
        released = true;
        // A dropped channel never calls sftp.close back, so "close" may never
        // fire. Release the share here, on abort/error/close, exactly once.
        if (paced) activePacedReads = Math.max(0, activePacedReads - 1);
        options.signal?.removeEventListener("abort", abort);
        lease.release(broken);
      };
      const abort = (): void => {
        finish(true);
        stream.destroy(new Error("Transfer interrupted"));
      };
      stream.once("close", () => finish(!stream.completed));
      stream.once("error", () => finish(true));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      return stream;
    } catch (err) {
      lease.release(true);
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", abortOpen);
    }
  }

  async createWriteStream(p: string, mode?: number, options: WriteOptions = {}): Promise<TransferWriteStream> {
    options.signal?.throwIfAborted();
    const lease = await this.acquireChannel(options.shared === true, options.signal);
    // Abort even while OPEN is pending; a dead channel may never call it back.
    const abortOpen = (): void => lease.release(true);
    options.signal?.addEventListener("abort", abortOpen, { once: true });
    try {
      options.signal?.throwIfAborted();
      const stream = await createPipelinedWriteStream(lease.sftp, p, mode, { start: options.start, meta: options.meta });
      let released = false;
      const finish = (broken: boolean): void => {
        if (released) return;
        released = true;
        options.signal?.removeEventListener("abort", abort);
        lease.release(broken);
      };
      const abort = (): void => {
        finish(true);
        stream.destroy(new Error("Transfer interrupted"));
      };
      // The write only counts once CLOSE is acknowledged (late quota/disk errors).
      stream.once("close", () => finish(!stream.committed));
      stream.once("error", () => finish(true));
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      return stream;
    } catch (err) {
      lease.release(true);
      throw err;
    } finally {
      options.signal?.removeEventListener("abort", abortOpen);
    }
  }

  async copyFile(sourcePath: string, destPartPath: string, options: CopyFileOptions = {}): Promise<boolean> {
    if (!this.copyDataSupported) return false;
    options.signal?.throwIfAborted();
    const lease = await this.sessions.acquireTransferChannel(this.sessionId, options.signal);
    let released = false;
    const release = (broken: boolean): void => {
      if (released) return;
      released = true;
      options.signal?.removeEventListener("abort", onAbort);
      lease.release(broken);
    };
    const onAbort = (): void => release(true);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    let srcHandle: Buffer | null = null;
    let dstHandle: Buffer | null = null;
    let used = false;
    const closeHandle = (sftp: SFTPWrapper, handle: Buffer): Promise<void> =>
      new Promise<void>((resolve, reject) => sftp.close(handle, (err) => (err ? reject(err) : resolve())));
    try {
      options.signal?.throwIfAborted();
      const sftp = lease.sftp;
      if (typeof sftp.ext_copy_data !== "function") {
        this.copyDataSupported = false;
        release(false);
        return false;
      }
      const exts = (sftp as unknown as { _extensions?: Record<string, string> })._extensions;
      if (exts && exts["copy-data"] !== "1") {
        this.copyDataSupported = false;
        release(false);
        return false;
      }
      used = true;
      srcHandle = await new Promise<Buffer>((resolve, reject) =>
        sftp.open(sourcePath, "r", 0o600, (err, handle) => (err ? reject(err) : resolve(handle))),
      );
      options.signal?.throwIfAborted();
      dstHandle = await new Promise<Buffer>((resolve, reject) =>
        sftp.open(destPartPath, "w", options.mode ?? 0o600, (err, handle) => (err ? reject(err) : resolve(handle))),
      );
      options.signal?.throwIfAborted();
      try {
        await new Promise<void>((resolve, reject) =>
          sftp.ext_copy_data(srcHandle!, 0, options.size ?? 0, dstHandle!, 0, (err) => (err ? reject(err) : resolve())),
        );
      } catch (err) {
        if ((err as { code?: number }).code === 8 || /unsupported|not support/i.test((err as Error).message)) {
          this.copyDataSupported = false;
          const src = srcHandle;
          const dst = dstHandle;
          srcHandle = null;
          dstHandle = null;
          await Promise.allSettled([...(src ? [closeHandle(sftp, src)] : []), ...(dst ? [closeHandle(sftp, dst)] : [])]);
          await new Promise<void>((resolve) => sftp.unlink(destPartPath, () => resolve()));
          release(false);
          return false;
        }
        throw err;
      }
      options.signal?.throwIfAborted();
      if (options.meta) {
        const t = Math.floor(options.meta.mtimeMs / 1000);
        const mode = options.meta.mode != null ? options.meta.mode & 0o7777 : undefined;
        await new Promise<void>((resolve, reject) =>
          sftp.fsetstat(dstHandle!, { mode, atime: t, mtime: t }, (err) => (err ? reject(err) : resolve())),
        );
      }
      const src = srcHandle;
      const dst = dstHandle;
      srcHandle = null;
      dstHandle = null;
      await Promise.all([closeHandle(sftp, src), closeHandle(sftp, dst)]);
      release(false);
      return true;
    } catch (err) {
      const sftp = lease.sftp;
      if (srcHandle) sftp.close(srcHandle, () => {});
      if (dstHandle) sftp.close(dstHandle, () => {});
      release(used || (err as Error)?.name !== "AbortError");
      throw err;
    }
  }

  setMeta(p: string, meta: { mtimeMs: number; mode?: number }): Promise<void> {
    return this.withMeta(async (sftp) => {
      const t = Math.floor(meta.mtimeMs / 1000);
      const requests: Promise<void>[] = [
        new Promise<void>((resolve, reject) => sftp.utimes(p, t, t, (err) => (err ? reject(err) : resolve()))),
      ];
      if (meta.mode != null) {
        requests.push(
          new Promise<void>((resolve, reject) => sftp.chmod(p, meta.mode! & 0o7777, (err) => (err ? reject(err) : resolve()))),
        );
      }
      await Promise.all(requests);
    });
  }

  renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    return this.withMeta(async (sftp) => {
      options.signal?.throwIfAborted();
      try {
        await new Promise<void>((resolve, reject) =>
          sftp.ext_openssh_rename(from, to, (err) => (err ? reject(err) : resolve())),
        );
      } catch (err) {
        // A queued or fallback rename must not be issued after the abort.
        options.signal?.throwIfAborted();
        if ((err as { code?: number }).code !== 8 && !/unsupported|not support/i.test((err as Error).message)) throw err;
        await new Promise<void>((resolve, reject) => sftp.rename(from, to, (error) => (error ? reject(error) : resolve())));
      }
    }, options.signal);
  }

  removeFile(p: string): Promise<void> {
    return this.withMeta(
      (sftp) =>
        new Promise<void>((resolve, reject) =>
          sftp.unlink(p, (err) => (!err || (err as { code?: number }).code === 2 ? resolve() : reject(err))),
        ),
    );
  }

  dispose(): void {
    // Each operation releases its own lease.
  }
}

function ftpEndpointStat(info: FileInfo): EndpointStat {
  const type = info.type === FileType.Directory ? 0o040000 : info.type === FileType.SymbolicLink ? 0o120000 : 0o100000;
  const permissions = info.permissions;
  const mode =
    type |
    (permissions ? (permissions.user << 6) | (permissions.group << 3) | permissions.world : info.isDirectory ? 0o755 : 0o644);
  return {
    size: info.size ?? 0,
    mtimeMs: info.modifiedAt?.getTime() ?? 0,
    mode,
    isDir: info.isDirectory,
    isSymlink: info.isSymbolicLink,
  };
}

function checkFtpPath(path: string): void {
  if (/[\r\n]/.test(path)) throw new Error("Invalid FTP path");
}

class FtpEndpoint implements TransferEndpoint {
  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private async withMeta<T>(fn: (client: FtpClient) => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    const lease = await this.sessions.acquireFtpClient(this.sessionId, signal);
    try {
      signal?.throwIfAborted();
      const result = await withTimeout(fn(lease.client), META_TIMEOUT_MS);
      lease.release();
      return result;
    } catch (err) {
      // An abort after RNFR leaves the control connection mid-rename.
      lease.release(true);
      throw err;
    }
  }

  async statOrNull(p: string): Promise<EndpointStat | null> {
    checkFtpPath(p);
    if (p === "/") return { size: 0, mtimeMs: 0, mode: 0o040755, isDir: true, isSymlink: false };
    const slash = p.lastIndexOf("/");
    const parent = slash <= 0 ? "/" : p.slice(0, slash);
    const name = p.slice(slash + 1);
    return this.withMeta(async (ftp) => {
      const info = (await ftp.list(parent)).find((entry) => entry.name === name);
      return info ? ftpEndpointStat(info) : null;
    });
  }

  fileVersion(p: string): Promise<{ size: number; mtimeMs: number }> {
    checkFtpPath(p);
    return this.withMeta(async (ftp) => {
      try {
        return { size: await ftp.size(p), mtimeMs: (await ftp.lastMod(p)).getTime() };
      } catch (err) {
        if (![500, 502, 504].includes(Number((err as { code?: number }).code))) throw err;
        const slash = p.lastIndexOf("/");
        const info = (await ftp.list(p.slice(0, slash) || "/")).find((entry) => entry.name === p.slice(slash + 1));
        if (!info) throw new Error(`Source disappeared: ${p}`);
        return { size: info.size, mtimeMs: info.modifiedAt?.getTime() ?? 0 };
      }
    });
  }

  fileSize(p: string): Promise<number> {
    checkFtpPath(p);
    return this.withMeta(async (ftp) => {
      try {
        return await ftp.size(p);
      } catch (err) {
        if (![500, 502, 504].includes(Number((err as { code?: number }).code))) throw err;
        const slash = p.lastIndexOf("/");
        const info = (await ftp.list(p.slice(0, slash) || "/")).find((entry) => entry.name === p.slice(slash + 1));
        if (!info) throw new Error(`Staged file disappeared: ${p}`);
        return info.size;
      }
    });
  }

  listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    checkFtpPath(dir);
    return this.withMeta(async (ftp) =>
      (await ftp.list(dir)).map((entry) => ({ name: entry.name, stat: ftpEndpointStat(entry) })),
    );
  }

  async mkdirp(p: string): Promise<void> {
    checkFtpPath(p);
    await this.withMeta((ftp) => ftp.ensureDir(p));
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    checkFtpPath(p);
    const lease = await this.sessions.acquireFtpClient(this.sessionId, options.signal);
    if (options.signal?.aborted) {
      lease.release();
      options.signal.throwIfAborted();
    }
    // Data EOF is not success: wait for the FTP control connection's final reply.
    const output = new PassThrough();
    let settled = false;
    const sink = new Writable({
      write(chunk, encoding, callback) {
        if (output.write(chunk, encoding)) callback();
        else output.once("drain", callback);
      },
    });
    sink.on("error", () => {});
    const abort = (): void => {
      output.destroy(new Error("Transfer interrupted"));
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    output.on("error", () => {});
    output.once("close", () => {
      options.signal?.removeEventListener("abort", abort);
      if (!settled) {
        lease.release(true);
        sink.destroy();
      }
    });
    void lease.client.downloadTo(sink, p, options.start ?? 0).then(
      () => {
        settled = true;
        lease.release();
        output.end();
      },
      (err) => {
        settled = true;
        lease.release(true);
        output.destroy(err as Error);
      },
    );
    return output;
  }

  async createWriteStream(p: string, _mode?: number, options: WriteOptions = {}): Promise<Writable> {
    checkFtpPath(p);
    const lease = await this.sessions.acquireFtpClient(this.sessionId, options.signal);
    if (options.signal?.aborted) {
      lease.release();
      options.signal.throwIfAborted();
    }
    const input = new PassThrough();
    input.on("error", () => {});
    let dataReady = Promise.resolve();
    if (ftpTlsMode(this.sessions.protocol(this.sessionId))) {
      const prepare = lease.client.prepareTransfer;
      dataReady = new Promise<void>((resolve) => {
        const prepareUpload: typeof prepare = async (ftp) => {
          try {
            const response = await prepare(ftp);
            const socket = ftp.dataSocket as (TLSSocket & { secureConnecting?: boolean }) | undefined;
            if (socket instanceof TLSSocket && socket.secureConnecting) socket.once("secureConnect", resolve);
            else resolve();
            return response;
          } finally {
            // basic-ftp may replace the strategy itself after selecting EPSV/PASV.
            if (lease.client.prepareTransfer === prepareUpload) lease.client.prepareTransfer = prepare;
          }
        };
        lease.client.prepareTransfer = prepareUpload;
      });
    }
    let settled = false;
    const uploaded = lease.client.uploadFrom(input, p);
    const output = new Writable({
      write(chunk, encoding, callback) {
        if (input.write(chunk, encoding)) callback();
        else input.once("drain", callback);
      },
      final(callback) {
        // basic-ftp can start piping before TLS finishes. Ending an empty
        // source then closes the data socket during its handshake.
        void dataReady.then(() => {
          if (output.destroyed) return;
          input.end();
          uploaded.then(
            () => callback(),
            (err) => callback(err as Error),
          );
        });
      },
      destroy(err, callback) {
        if (!settled) lease.release(true);
        input.destroy();
        callback(err);
      },
    });
    const abort = (): void => {
      output.destroy(new Error("Transfer interrupted"));
    };
    output.on("error", () => {});
    options.signal?.addEventListener("abort", abort, { once: true });
    output.once("close", () => options.signal?.removeEventListener("abort", abort));
    void uploaded.then(
      () => {
        settled = true;
        lease.release();
      },
      (err) => {
        settled = true;
        lease.release(true);
        output.destroy(err as Error);
      },
    );
    return output;
  }

  setMeta(p: string, meta: { mtimeMs: number; mode?: number }): Promise<void> {
    checkFtpPath(p);
    return this.withMeta(async (ftp) => {
      const stamp = new Date(meta.mtimeMs).toISOString().replace(/[-:T]/g, "").slice(0, 14);
      await ftp.sendIgnoringError(`MFMT ${stamp} ${p}`);
      if (meta.mode != null) await ftp.sendIgnoringError(`SITE CHMOD ${(meta.mode & 0o7777).toString(8)} ${p}`);
    });
  }

  renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    checkFtpPath(from);
    checkFtpPath(to);
    const signal = options.signal;
    return this.withMeta(async (ftp) => {
      signal?.throwIfAborted();
      const validFrom = await ftp.protectWhitespace(from);
      const validTo = await ftp.protectWhitespace(to);
      signal?.throwIfAborted();
      await ftp.send(`RNFR ${validFrom}`);
      signal?.throwIfAborted();
      await ftp.send(`RNTO ${validTo}`);
    }, signal);
  }

  removeFile(p: string): Promise<void> {
    checkFtpPath(p);
    return this.withMeta(async (ftp) => {
      await ftp.remove(p, true);
    });
  }

  dispose(): void {
    // Each operation releases its own lease.
  }
}

export function makeEndpoint(
  sessions: SessionManager,
  ref: { kind: "local" } | { kind: "sftp"; sessionId: string },
): TransferEndpoint {
  if (ref.kind === "local") return new LocalEndpoint();
  const protocol = sessions.protocol(ref.sessionId);
  if (protocol === "s3") return new S3Endpoint(sessions, ref.sessionId);
  if (protocol === "smb") return new SmbEndpoint(sessions, ref.sessionId);
  if (protocol === "scp") return new ScpEndpoint(sessions, ref.sessionId);
  if (isWebDav(protocol)) return new WebDavEndpoint(sessions, ref.sessionId);
  return protocol === "sftp" ? new SftpEndpoint(sessions, ref.sessionId) : new FtpEndpoint(sessions, ref.sessionId);
}
