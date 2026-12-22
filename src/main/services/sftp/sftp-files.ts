import type { DirListing, Entry } from "@shared/fs/fs.types";
import type { FileEntryWithStats, SFTPWrapper, Stats } from "ssh2";
import { alreadyExists, joinRemote, remoteError, sumFolder } from "../remote-files/remote-files.utils";
import { isDirMode, kindFromMode } from "../../utils/file-mode";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "./session-manager";
import { mapLimit } from "../../utils/concurrency";

const SYMLINK_STAT_CONCURRENCY = 8;

/** SFTP status codes that name a cause. ssh2 reports the number as `code`. */
const STATUS_CODES: Record<number, string> = { 2: "ENOENT", 3: "EACCES", 8: "ENOTSUP" };
const STATUS_FAILURE = 4;

function sftpError(err: Error): Error {
  const code = STATUS_CODES[(err as { code?: unknown }).code as number];
  return code ? Object.assign(err, { code }) : err;
}

/** The server answered about this one folder, so the connection is fine and a walk can go on. */
function isFolderFailure(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return code === "ENOENT" || code === "EACCES" || code === STATUS_FAILURE;
}

type Reply<T> = (err: Error | null | undefined, value: T) => void;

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

  /** One request with a deadline. A channel that stops answering is dropped. */
  private request<T>(
    sftp: SFTPWrapper,
    label: string,
    send: (reply: Reply<T>) => void,
    onTimeout: () => void = () => this.sessions.invalidateBrowseChannel(this.sessionId, sftp),
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        onTimeout();
        reject(remoteError("ETIMEDOUT", `SFTP ${label} timed out`));
      }, this.timeoutMs);
      timer.unref?.();
      try {
        send((err, value) => {
          clearTimeout(timer);
          if (err) reject(sftpError(err));
          else resolve(value);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  private statTarget(sftp: SFTPWrapper, p: string): Promise<Stats> {
    return this.request<Stats>(sftp, "stat", (reply) => sftp.stat(p, reply));
  }

  private lstat(sftp: SFTPWrapper, p: string): Promise<Stats> {
    return this.request<Stats>(sftp, "lstat", (reply) => sftp.lstat(p, reply));
  }

  private exists(sftp: SFTPWrapper, p: string): Promise<boolean> {
    return this.request<boolean>(sftp, "lstat", (reply) => sftp.lstat(p, (err) => reply(null, !err)));
  }

  async list(dirPath: string): Promise<DirListing> {
    const sftp = await this.channel();
    const raw = await this.request<FileEntryWithStats[]>(sftp, "readdir", (reply) => sftp.readdir(dirPath, reply));
    const entries: Entry[] = raw.map((r) => {
      const kind = kindFromMode(r.attrs.mode);
      return {
        name: r.filename,
        path: joinRemote(dirPath, r.filename),
        kind,
        ...(kind === "symlink" ? { targetKind: "unknown" as const } : {}),
        size: r.attrs.size ?? 0,
        mtimeMs: (r.attrs.mtime ?? 0) * 1000,
        mode: r.attrs.mode ?? 0,
        hidden: r.filename.startsWith("."),
      };
    });

    const links = entries.filter((e) => e.kind === "symlink");
    await mapLimit(links, SYMLINK_STAT_CONCURRENCY, async (entry) => {
      try {
        const stats = await this.statTarget(sftp, entry.path);
        entry.targetKind = kindFromMode(stats.mode) === "dir" ? "dir" : "file";
        entry.size = stats.size;
        entry.mtimeMs = stats.mtime * 1000;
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
      size: stats.size ?? 0,
      mtimeMs: (stats.mtime ?? 0) * 1000,
      mode: stats.mode ?? 0,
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
    const entries = await this.request<FileEntryWithStats[]>(sftp, "readdir", (reply) => sftp.readdir(p, reply));
    for (const entry of entries) await this.remove(joinRemote(p, entry.filename));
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
      const entries = await this.request<FileEntryWithStats[]>(
        sftp,
        `readdir for ${dir}`,
        (reply) => sftp.readdir(dir, reply),
        () => {},
      );
      return entries.map((e) => ({
        kind: kindFromMode(e.attrs.mode ?? 0),
        path: joinRemote(dir, e.filename),
        size: e.attrs.size ?? 0,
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
