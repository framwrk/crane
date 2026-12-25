import type { DirListing, Entry } from "@shared/fs/fs.types";
import type { FileEntryWithStats, SFTPWrapper, Stats } from "ssh2";
import { alreadyExists, joinRemote, sumFolder, withTimeout } from "../remote-files/remote-files.utils";
import { isDirMode, kindFromMode } from "../../utils/file-mode";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "./session-manager";
import { mapLimit } from "../../utils/concurrency";

const SYMLINK_STAT_CONCURRENCY = 8;

/** SFTP status codes that name a cause. ssh2 reports the number as `code`. */
const STATUS_CODES: Record<number, string> = { 2: "ENOENT", 3: "EACCES", 8: "ENOTSUP" };
const STATUS_FAILURE = 4;

export function sftpError(err: unknown): unknown {
  const code = STATUS_CODES[(err as { code?: unknown }).code as number];
  return code ? Object.assign(err as Error, { code }) : err;
}

/** The server answered about this one folder, so the connection is fine and a walk can go on. */
function isFolderFailure(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT" || code === "EACCES" || code === STATUS_FAILURE;
}

type Reply<T> = (err: Error | null | undefined, value: T) => void;

/** One request as a promise, with the server's status turned into a standard code. */
function ask<T>(send: (reply: Reply<T>) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    send((err, value) => (err ? reject(sftpError(err)) : resolve(value)));
  });
}

/** Attributes of the path itself: a link's own, not its target's. Servers may leave any of them out. */
export interface SftpStat {
  size: number;
  mtimeMs: number;
  mode: number;
}

function sftpStat(attrs: Partial<Stats>): SftpStat {
  return { size: attrs.size ?? 0, mtimeMs: (attrs.mtime ?? 0) * 1000, mode: attrs.mode ?? 0 };
}

export async function listSftp(sftp: SFTPWrapper, dir: string): Promise<{ name: string; stat: SftpStat }[]> {
  const entries = await ask<FileEntryWithStats[]>((reply) => sftp.readdir(dir, reply));
  return entries.map((entry) => ({ name: entry.filename, stat: sftpStat(entry.attrs) }));
}

export async function lstatSftp(sftp: SFTPWrapper, p: string): Promise<SftpStat> {
  return sftpStat(await ask<Stats>((reply) => sftp.lstat(p, reply)));
}

export async function lstatSftpOrNull(sftp: SFTPWrapper, p: string): Promise<SftpStat | null> {
  try {
    return await lstatSftp(sftp, p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Browsing over the Session's one browse channel, which multiplexes requests. */
export class SftpFiles implements RemoteFileAdapter {
  constructor(
    private sessions: SessionManager,
    private sessionId: string,
    private timeoutMs: number,
  ) {}

  private channel(): Promise<SFTPWrapper> {
    return this.sessions.ensureBrowseChannel(this.sessionId);
  }

  /** A request's answer within the deadline. A channel that stops answering is dropped. */
  private within<T>(
    sftp: SFTPWrapper,
    label: string,
    answer: Promise<T>,
    onTimeout: () => void = () => this.sessions.invalidateBrowseChannel(this.sessionId, sftp),
  ): Promise<T> {
    return withTimeout(answer, this.timeoutMs, `SFTP ${label} timed out`, onTimeout);
  }

  private request<T>(sftp: SFTPWrapper, label: string, send: (reply: Reply<T>) => void, onTimeout?: () => void): Promise<T> {
    return this.within(sftp, label, ask(send), onTimeout);
  }

  private async statTarget(sftp: SFTPWrapper, p: string): Promise<SftpStat> {
    return sftpStat(await this.request<Stats>(sftp, "stat", (reply) => sftp.stat(p, reply)));
  }

  private lstat(sftp: SFTPWrapper, p: string): Promise<SftpStat> {
    return this.within(sftp, "lstat", lstatSftp(sftp, p));
  }

  private exists(sftp: SFTPWrapper, p: string): Promise<boolean> {
    return this.request<boolean>(sftp, "lstat", (reply) => sftp.lstat(p, (err) => reply(null, !err)));
  }

  async list(dirPath: string): Promise<DirListing> {
    const sftp = await this.channel();
    const raw = await this.within(sftp, "readdir", listSftp(sftp, dirPath));
    const entries: Entry[] = raw.map(({ name, stat }) => {
      const kind = kindFromMode(stat.mode);
      return {
        name,
        path: joinRemote(dirPath, name),
        kind,
        ...(kind === "symlink" ? { targetKind: "unknown" as const } : {}),
        ...stat,
        hidden: name.startsWith("."),
      };
    });

    const links = entries.filter((e) => e.kind === "symlink");
    await mapLimit(links, SYMLINK_STAT_CONCURRENCY, async (entry) => {
      try {
        const stats = await this.statTarget(sftp, entry.path);
        entry.targetKind = kindFromMode(stats.mode) === "dir" ? "dir" : "file";
        entry.size = stats.size;
        entry.mtimeMs = stats.mtimeMs;
      } catch {
        entry.targetKind = "unknown";
      }
    });

    return { path: dirPath, entries, availBytes: null };
  }

  async stat(p: string): Promise<Entry> {
    const sftp = await this.channel();
    let stats = await this.lstat(sftp, p);
    const kind = kindFromMode(stats.mode);
    let targetKind: Entry["targetKind"];
    if (kind === "symlink") {
      try {
        stats = await this.statTarget(sftp, p);
        targetKind = kindFromMode(stats.mode) === "dir" ? "dir" : "file";
      } catch {
        targetKind = "unknown";
      }
    }
    const name = p === "/" ? "/" : p.slice(p.lastIndexOf("/") + 1);
    return {
      name,
      path: p,
      kind,
      ...(kind === "symlink" ? { targetKind } : {}),
      ...stats,
      hidden: name.startsWith("."),
    };
  }

  async mkdir(p: string): Promise<void> {
    const sftp = await this.channel();
    try {
      await this.request<void>(sftp, "mkdir", (reply) => sftp.mkdir(p, (err) => reply(err, undefined)));
    } catch (err) {
      // SFTP has no status for "already exists"; servers answer with a plain failure.
      if ((err as { code?: unknown }).code === STATUS_FAILURE && (await this.exists(sftp, p))) throw alreadyExists(p);
      throw err;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    const sftp = await this.channel();
    if (await this.exists(sftp, to)) throw alreadyExists(to);
    await this.request<void>(sftp, "rename", (reply) => sftp.rename(from, to, (err) => reply(err, undefined)));
  }

  async remove(p: string): Promise<void> {
    const sftp = await this.channel();
    const { mode } = await this.lstat(sftp, p);
    if (!isDirMode(mode)) {
      await this.request<void>(sftp, "unlink", (reply) => sftp.unlink(p, (err) => reply(err, undefined)));
      return;
    }
    const entries = await this.within(sftp, "readdir", listSftp(sftp, p));
    for (const { name } of entries) await this.remove(joinRemote(p, name));
    await this.request<void>(sftp, "rmdir", (reply) => sftp.rmdir(p, (err) => reply(err, undefined)));
  }

  async chmod(p: string, mode: number): Promise<void> {
    const sftp = await this.channel();
    await this.request<void>(sftp, "chmod", (reply) => sftp.chmod(p, mode & 0o7777, (err) => reply(err, undefined)));
  }

  async readBytes(p: string, maxBytes: number): Promise<Buffer> {
    if (maxBytes <= 0) return Buffer.alloc(0);
    const sftp = await this.channel();
    const stream = sftp.createReadStream(p, { autoClose: true });
    return this.request<Buffer>(
      sftp,
      "readBytes",
      (reply) => {
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
          total += chunk.length;
          if (total < maxBytes) return;
          stream.destroy();
          reply(null, Buffer.concat(chunks).subarray(0, maxBytes));
        });
        stream.on("end", () => reply(null, Buffer.concat(chunks)));
        stream.on("error", (err: Error) => reply(err, Buffer.alloc(0)));
      },
      () => {
        stream.destroy();
        this.sessions.invalidateBrowseChannel(this.sessionId, sftp);
      },
    );
  }

  /** Walks on a leased transfer channel, so browsing stays responsive meanwhile. */
  async folderSize(p: string): Promise<number> {
    const { sftp, release } = await this.sessions.acquireTransferChannel(this.sessionId);
    const list = async (dir: string): Promise<Pick<Entry, "kind" | "path" | "size">[]> => {
      const entries = await this.within(sftp, `readdir for ${dir}`, listSftp(sftp, dir), () => {});
      return entries.map(({ name, stat }) => ({
        kind: kindFromMode(stat.mode),
        path: joinRemote(dir, name),
        size: stat.size,
      }));
    };
    let broken = false;
    try {
      return await sumFolder(p, list, (err) => !isFolderFailure(err));
    } catch (err) {
      broken = !isFolderFailure(err);
      throw err;
    } finally {
      release(broken);
    }
  }
}
