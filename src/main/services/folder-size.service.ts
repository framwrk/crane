import { type Dirent, promises as fs } from "fs";
import type { FileInfo } from "basic-ftp";
import { S3Service } from "./s3/s3.service";
import type { SFTPWrapper } from "ssh2";
import { ScpService } from "./scp/scp.service";
import type { SessionManager } from "./sftp/session-manager";
import type { SizeTarget } from "@shared/fs/fs.types";
import { SmbService } from "./smb/smb.service";
import { WebDavService } from "./webdav/webdav.service";
import { isDirMode } from "../utils/file-mode";
import { isWebDav } from "@shared/sftp/sftp.utils";
import { join } from "path";
import { mapLimit } from "../utils/concurrency";
import { remotePath } from "@shared/path/path.utils";

const LOCAL_WALK_CONCURRENCY = 32;

const LOCAL_JOBS = 4;
const DEFAULT_REMOTE_OP_TIMEOUT_MS = 20_000;

function timeoutError(message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = "ETIMEDOUT";
  return err;
}

function isTimeoutError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT";
}

/**
 * Remote sizing jobs per session — deliberately one. A session already holds
 * the browse channel plus up to MAX_CONCURRENCY + 1 transfer channels, which
 * at the top of the range is 9 of OpenSSH's default MaxSessions of 10. One
 * more is all that fits for the sizing walk.
 */
const REMOTE_JOBS_PER_SESSION = 1;

function cacheKey(target: SizeTarget, path: string): string {
  return target.kind === "local" ? `local\0${path}` : `${target.sessionId}\0${path}`;
}

class Gate {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private limit: number) {}

  async run<T>(fn: () => Promise<T>, cancelled: () => boolean): Promise<T | null> {
    let waited = false;
    if (this.active >= this.limit) {
      waited = true;
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    if (cancelled()) {
      if (waited) this.next();
      return null;
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.next();
    }
  }

  private next(): void {
    this.queue.shift()?.();
  }
}

async function walkLocal(root: string): Promise<number> {
  let total = 0;
  let level = [root];
  while (level.length > 0) {
    const next: string[] = [];
    // Each directory returns its own subtotal. Accumulating into a shared
    // `total` here would lose updates: `total += await …` reads total before
    // it suspends, so concurrent directories overwrite each other.
    const subtotals = await mapLimit(level, LOCAL_WALK_CONCURRENCY, async (dir): Promise<number> => {
      let dirents: Dirent[];
      try {
        dirents = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return 0;
      }
      let subtotal = 0;
      for (const dirent of dirents) {
        const full = join(dir, dirent.name);
        // Dirent types come from lstat, so a symlink to a directory is not a
        // directory here and is never descended into.
        if (dirent.isDirectory()) {
          next.push(full);
          continue;
        }
        try {
          const { size } = await fs.lstat(full);
          subtotal += size;
        } catch {
          // Vanished between readdir and lstat.
        }
      }
      return subtotal;
    });
    for (const subtotal of subtotals) total += subtotal;
    level = next;
  }
  return total;
}

function readdirRemote(
  sftp: SFTPWrapper,
  dir: string,
  timeoutMs: number,
): Promise<{ filename: string; attrs: { size: number; mode: number } }[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(timeoutError(`SFTP readdir timed out for ${dir}`));
    }, timeoutMs);
    timer.unref?.();
    sftp.readdir(dir, (err, list) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(list);
    });
  });
}

async function walkRemote(sessions: SessionManager, sessionId: string, root: string, timeoutMs: number): Promise<number> {
  const { sftp, release } = await sessions.acquireTransferChannel(sessionId);
  let broken = false;
  try {
    let total = 0;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let list: { filename: string; attrs: { size: number; mode: number } }[];
      try {
        list = await readdirRemote(sftp, dir, timeoutMs);
      } catch (err) {
        if (isTimeoutError(err)) {
          broken = true;
          throw err;
        }
        continue;
      }
      for (const child of list) {
        const full = remotePath.join(dir, child.filename);
        if (isDirMode(child.attrs.mode ?? 0)) stack.push(full);
        else total += child.attrs.size ?? 0;
      }
    }
    return total;
  } catch (err) {
    broken = true;
    throw err;
  } finally {
    release(broken);
  }
}

function listFtpWithTimeout(
  client: { list(dir: string): Promise<FileInfo[]>; close(): void },
  dir: string,
  timeoutMs: number,
): Promise<FileInfo[]> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        client.close();
      } catch {
        // Ignore close failure on timeout.
      }
      reject(timeoutError(`FTP list timed out for ${dir}`));
    }, timeoutMs);
    timer.unref?.();
    client.list(dir).then(
      (list) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(list);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function walkFtp(sessions: SessionManager, sessionId: string, root: string, timeoutMs: number): Promise<number> {
  const { client, release } = await sessions.acquireFtpClient(sessionId);
  let broken = false;
  try {
    let total = 0;
    const stack = [root];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let list: FileInfo[];
      try {
        list = await listFtpWithTimeout(client, dir, timeoutMs);
      } catch (err) {
        if (client.closed || isTimeoutError(err)) {
          broken = true;
          throw err;
        }
        continue;
      }
      for (const child of list) {
        const full = remotePath.join(dir, child.name);
        if (child.isDirectory) stack.push(full);
        else total += child.size ?? 0;
      }
    }
    return total;
  } finally {
    release(broken);
  }
}

export class FolderSizes {
  private cache = new Map<string, number>();
  private inflight = new Map<string, Promise<number | null>>();
  private wanted = new Set<string>();
  private localGate = new Gate(LOCAL_JOBS);
  private remoteGates = new Map<string, Gate>();
  private s3: S3Service;
  private scp: ScpService;
  private smb: SmbService;
  private webdav: WebDavService;
  private timeoutMs: number;

  constructor(
    private sessions: SessionManager,
    options?: { timeoutMs?: number },
  ) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_OP_TIMEOUT_MS;
    this.s3 = new S3Service(sessions);
    this.scp = new ScpService(sessions);
    this.smb = new SmbService(sessions);
    this.webdav = new WebDavService(sessions);
  }

  private remoteGate(sessionId: string): Gate {
    let gate = this.remoteGates.get(sessionId);
    if (!gate) {
      gate = new Gate(REMOTE_JOBS_PER_SESSION);
      this.remoteGates.set(sessionId, gate);
    }
    return gate;
  }

  /**
   * Total bytes under `path`, from cache when possible. Resolves null when the
   * request was cancelled before it started.
   */
  get(target: SizeTarget, path: string): Promise<number | null> {
    const key = cacheKey(target, path);
    const cached = this.cache.get(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const existing = this.inflight.get(key);
    if (existing) {
      this.wanted.add(key);
      return existing;
    }

    this.wanted.add(key);
    const cancelled = (): boolean => !this.wanted.has(key);
    const gate = target.kind === "local" ? this.localGate : this.remoteGate(target.sessionId);
    const job = gate
      .run(() => this.compute(target, path), cancelled)
      .then((total) => {
        if (total !== null) this.cache.set(key, total);
        return total;
      })
      .finally(() => {
        this.inflight.delete(key);
        this.wanted.delete(key);
      });
    this.inflight.set(key, job);
    return job;
  }

  private async compute(target: SizeTarget, path: string): Promise<number> {
    if (target.kind === "local") return walkLocal(path);
    const { sessionId } = target;
    const protocol = this.sessions.protocol(sessionId);
    if (protocol === "s3") return this.s3.folderSize(sessionId, path);
    if (protocol === "smb") return this.smb.folderSize(sessionId, path);
    if (protocol === "scp") return this.scp.folderSize(sessionId, path, this.timeoutMs);
    if (isWebDav(protocol)) return this.webdav.folderSize(sessionId, path);
    if (protocol !== "sftp") return walkFtp(this.sessions, sessionId, path, this.timeoutMs);
    return walkRemote(this.sessions, sessionId, path, this.timeoutMs);
  }

  /** Drop a queued request; work already started still finishes and caches. */
  cancel(target: SizeTarget, path: string): void {
    this.wanted.delete(cacheKey(target, path));
  }

  /** Forget cached totals for `path` and everything under it. */
  invalidate(target: SizeTarget, path: string): void {
    const self = cacheKey(target, path);
    const under = self.endsWith("/") ? self : `${self}/`;
    for (const key of this.cache.keys()) {
      if (key === self || key.startsWith(under)) this.cache.delete(key);
    }
  }

  /** Forget everything for a session, on disconnect or a dropped connection. */
  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    this.remoteGates.delete(sessionId);
  }
}
