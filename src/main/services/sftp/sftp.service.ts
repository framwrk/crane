import type { DirListing, Entry } from "@shared/fs/fs.types";
import { type FileInfo, FileType, type Client as FtpClient } from "basic-ftp";
import { isDirMode, kindFromMode } from "../../utils/file-mode";
import { PassThrough } from "stream";
import { S3Service } from "../s3/s3.service";
import type { SFTPWrapper } from "ssh2";
import { ScpService } from "../scp/scp.service";
import type { SessionManager } from "./session-manager";
import { SmbService } from "../smb/smb.service";
import { WebDavService } from "../webdav/webdav.service";
import { isWebDav } from "@shared/sftp/sftp.utils";
import { mapLimit } from "../../utils/concurrency";

const SYMLINK_STAT_CONCURRENCY = 8;
export const DEFAULT_BROWSE_TIMEOUT_MS = 20_000;

function timeoutError(message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = "ETIMEDOUT";
  return err;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // Ignore cleanup errors on timeout.
      }
      reject(timeoutError(message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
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

function joinRemote(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

function ftpMode(info: FileInfo): number {
  const type = info.type === FileType.Directory ? 0o040000 : info.type === FileType.SymbolicLink ? 0o120000 : 0o100000;
  const p = info.permissions;
  return type | (p ? (p.user << 6) | (p.group << 3) | p.world : info.isDirectory ? 0o755 : 0o644);
}

function ftpEntry(dir: string, info: FileInfo): Entry {
  const mode = ftpMode(info);
  const kind = kindFromMode(mode);
  return {
    name: info.name,
    path: joinRemote(dir, info.name),
    kind,
    ...(kind === "symlink" ? { targetKind: "unknown" as const } : {}),
    size: info.size ?? 0,
    mtimeMs: info.modifiedAt?.getTime() ?? 0,
    mode,
    hidden: info.name.startsWith("."),
  };
}

function assertSafeFtpPath(path: string): void {
  if (/[\r\n]/.test(path)) throw new Error("Invalid FTP path");
}

export class SftpService {
  private ftpTails = new Map<string, Promise<void>>();
  private s3: S3Service;
  private scp: ScpService;
  private smb: SmbService;
  private webdav: WebDavService;
  private timeoutMs: number;

  constructor(
    private sessions: SessionManager,
    options?: { timeoutMs?: number },
  ) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_BROWSE_TIMEOUT_MS;
    this.s3 = new S3Service(sessions);
    this.scp = new ScpService(sessions);
    this.smb = new SmbService(sessions);
    this.webdav = new WebDavService(sessions);
  }

  private async getBrowseChannel(sessionId: string): Promise<SFTPWrapper> {
    if (typeof this.sessions.ensureBrowseChannel === "function") {
      return this.sessions.ensureBrowseChannel(sessionId);
    }
    return this.sessions.browseChannel(sessionId);
  }

  private async runSftp<T>(
    sessionId: string,
    label: string,
    op: (sftp: SFTPWrapper, resolve: (value: T) => void, reject: (err: Error) => void) => void,
  ): Promise<T> {
    const sftp = await this.getBrowseChannel(sessionId);
    return this.runOnSftp(sessionId, sftp, label, op);
  }

  private runOnSftp<T>(
    sessionId: string,
    sftp: SFTPWrapper,
    label: string,
    op: (sftp: SFTPWrapper, resolve: (value: T) => void, reject: (err: Error) => void) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.sessions.invalidateBrowseChannel?.(sessionId, sftp);
        reject(timeoutError(`SFTP ${label} timed out`));
      }, this.timeoutMs);
      timer.unref?.();
      const finishResolve = (value: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      try {
        op(sftp, finishResolve, finishReject);
      } catch (err) {
        finishReject(err as Error);
      }
    });
  }

  private withFtp<T>(sessionId: string, label: string, fn: (client: FtpClient) => Promise<T>): Promise<T> {
    const previous = this.ftpTails.get(sessionId) ?? Promise.resolve();
    const operation = previous
      .catch(() => {})
      .then(() => {
        const ftp = this.sessions.browseFtpClient(sessionId);
        return withTimeout(fn(ftp), this.timeoutMs, `FTP ${label} timed out`, () => ftp.close());
      });
    const tail = operation.then(
      () => undefined,
      () => undefined,
    );
    this.ftpTails.set(sessionId, tail);
    void tail.finally(() => {
      if (this.ftpTails.get(sessionId) === tail) this.ftpTails.delete(sessionId);
    });
    return operation;
  }

  async list(sessionId: string, dirPath: string): Promise<DirListing> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.list(sessionId, dirPath);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.list(sessionId, dirPath);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.list(sessionId, dirPath);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.list(sessionId, dirPath);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(dirPath);
      const entries = await this.withFtp(sessionId, "list", (ftp) => ftp.list(dirPath));
      return { path: dirPath, entries: entries.map((entry) => ftpEntry(dirPath, entry)), availBytes: null };
    }
    const sftp = await this.getBrowseChannel(sessionId);
    const raw = await this.runOnSftp<{ filename: string; attrs: { size: number; mtime: number; mode: number } }[]>(
      sessionId,
      sftp,
      "readdir",
      (ch, resolve, reject) => ch.readdir(dirPath, (err, entries) => (err ? reject(err) : resolve(entries))),
    );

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
        const stats = await this.statRaw(sessionId, sftp, entry.path);
        entry.targetKind = kindFromMode(stats.mode) === "dir" ? "dir" : "file";
        entry.size = stats.size;
        entry.mtimeMs = stats.mtime * 1000;
      } catch {
        entry.targetKind = "unknown";
      }
    });

    return { path: dirPath, entries, availBytes: null };
  }

  private statRaw(sessionId: string, sftp: SFTPWrapper, p: string): Promise<{ size: number; mtime: number; mode: number }> {
    return this.runOnSftp(sessionId, sftp, "stat", (ch, resolve, reject) =>
      ch.stat(p, (err, stats) => (err ? reject(err) : resolve(stats))),
    );
  }

  async stat(sessionId: string, p: string): Promise<Entry> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.stat(sessionId, p);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.stat(sessionId, p);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.stat(sessionId, p);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.stat(sessionId, p);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      if (p === "/") {
        return { name: "/", path: "/", kind: "dir", size: 0, mtimeMs: 0, mode: 0o040755, hidden: false };
      }
      const slash = p.lastIndexOf("/");
      const parent = slash <= 0 ? "/" : p.slice(0, slash);
      const name = p.slice(slash + 1);
      const found = await this.withFtp(sessionId, "stat", async (ftp) =>
        (await ftp.list(parent)).find((entry) => entry.name === name),
      );
      if (!found) {
        const err: NodeJS.ErrnoException = new Error(`Remote path not found: ${p}`);
        err.code = "ENOENT";
        throw err;
      }
      return ftpEntry(parent, found);
    }
    const sftp = await this.getBrowseChannel(sessionId);
    const lstats = await this.runOnSftp<{ size: number; mtime: number; mode: number }>(
      sessionId,
      sftp,
      "lstat",
      (ch, resolve, reject) => ch.lstat(p, (err, stats) => (err ? reject(err) : resolve(stats))),
    );
    const kind = kindFromMode(lstats.mode);
    let targetKind: Entry["targetKind"];
    let stats = lstats;
    if (kind === "symlink") {
      try {
        stats = await this.statRaw(sessionId, sftp, p);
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

  realpath(sessionId: string, p: string): Promise<string> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.realpath(sessionId, p);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.realpath(sessionId, p);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.realpath(sessionId, p);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.realpath(sessionId, p);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      return this.withFtp(sessionId, "realpath", async (ftp) => {
        await ftp.cd(p);
        return ftp.pwd();
      });
    }
    return this.runSftp(sessionId, "realpath", (ch, resolve, reject) =>
      ch.realpath(p, (err, resolved) => (err ? reject(err) : resolve(resolved))),
    );
  }

  mkdir(sessionId: string, p: string): Promise<void> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.mkdir(sessionId, p);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.mkdir(sessionId, p);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.mkdir(sessionId, p);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.mkdir(sessionId, p);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      return this.withFtp(sessionId, "mkdir", (ftp) => ftp.ensureDir(p));
    }
    return this.runSftp(sessionId, "mkdir", (ch, resolve, reject) => ch.mkdir(p, (err) => (err ? reject(err) : resolve())));
  }

  /** Create "untitled folder" (auto-numbered) inside dirPath; returns name. */
  async mkdirUnique(sessionId: string, dirPath: string): Promise<string> {
    const listing = await this.list(sessionId, dirPath);
    const names = new Set(listing.entries.map((e) => e.name));
    for (let i = 1; i < 1000; i++) {
      const name = i === 1 ? "untitled folder" : `untitled folder ${i}`;
      if (!names.has(name)) {
        await this.mkdir(sessionId, joinRemote(dirPath, name));
        return name;
      }
    }
    throw new Error("Could not find a free folder name");
  }

  /** Rename; refuses to overwrite an existing destination. */
  async rename(sessionId: string, from: string, to: string): Promise<void> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.rename(sessionId, from, to);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.rename(sessionId, from, to);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.rename(sessionId, from, to);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.rename(sessionId, from, to);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(from);
      assertSafeFtpPath(to);
      try {
        await this.stat(sessionId, to);
        const err: NodeJS.ErrnoException = new Error(`"${to.slice(to.lastIndexOf("/") + 1)}" already exists`);
        err.code = "EEXIST";
        throw err;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      await this.withFtp(sessionId, "rename", (ftp) => ftp.rename(from, to));
      return;
    }
    const sftp = await this.getBrowseChannel(sessionId);
    const exists = await this.runOnSftp<boolean>(sessionId, sftp, "lstat", (ch, resolve) =>
      ch.lstat(to, (err) => resolve(!err)),
    );
    if (exists) {
      const err: NodeJS.ErrnoException = new Error(`"${to.slice(to.lastIndexOf("/") + 1)}" already exists`);
      err.code = "EEXIST";
      throw err;
    }
    await this.runOnSftp<void>(sessionId, sftp, "rename", (ch, resolve, reject) =>
      ch.rename(from, to, (err) => (err ? reject(err) : resolve())),
    );
  }

  /**
   * Recursive delete. Symlinks are unlinked, never followed (§6), so a link
   * to "/" cannot take the server down with it.
   */
  async removeRecursive(sessionId: string, p: string): Promise<void> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.removeRecursive(sessionId, p);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.removeRecursive(sessionId, p);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.removeRecursive(sessionId, p);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.removeRecursive(sessionId, p);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      const entry = await this.stat(sessionId, p);
      await this.withFtp(sessionId, "remove", async (ftp) => {
        if (entry.kind === "dir") await ftp.removeDir(p);
        else await ftp.remove(p);
      });
      return;
    }
    const sftp = await this.getBrowseChannel(sessionId);
    const lstats = await this.runOnSftp<{ mode: number }>(sessionId, sftp, "lstat", (ch, resolve, reject) =>
      ch.lstat(p, (err, stats) => (err ? reject(err) : resolve(stats))),
    );
    if (isDirMode(lstats.mode)) {
      const entries = await this.runOnSftp<{ filename: string }[]>(sessionId, sftp, "readdir", (ch, resolve, reject) =>
        ch.readdir(p, (err, list) => (err ? reject(err) : resolve(list))),
      );
      for (const entry of entries) {
        await this.removeRecursive(sessionId, joinRemote(p, entry.filename));
      }
      await this.runOnSftp<void>(sessionId, sftp, "rmdir", (ch, resolve, reject) =>
        ch.rmdir(p, (err) => (err ? reject(err) : resolve())),
      );
    } else {
      await this.runOnSftp<void>(sessionId, sftp, "unlink", (ch, resolve, reject) =>
        ch.unlink(p, (err) => (err ? reject(err) : resolve())),
      );
    }
  }

  chmod(sessionId: string, p: string, mode: number): Promise<void> {
    if (this.sessions.protocol(sessionId) === "s3") {
      void p;
      void mode;
      return this.s3.chmod();
    }
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.chmod();
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.chmod();
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.chmod(sessionId, p, mode);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      return this.withFtp(sessionId, "chmod", async (ftp) => {
        await ftp.send(`SITE CHMOD ${(mode & 0o7777).toString(8)} ${p}`);
      });
    }
    return this.runSftp(sessionId, "chmod", (ch, resolve, reject) =>
      ch.chmod(p, mode & 0o7777, (err) => (err ? reject(err) : resolve())),
    );
  }

  /** Read up to maxBytes; used for inspector previews. */
  async readBytes(sessionId: string, p: string, maxBytes: number): Promise<Buffer> {
    if (this.sessions.protocol(sessionId) === "s3") return this.s3.readBytes(sessionId, p, maxBytes);
    if (this.sessions.protocol(sessionId) === "smb") return this.smb.readBytes(sessionId, p, maxBytes);
    if (isWebDav(this.sessions.protocol(sessionId))) return this.webdav.readBytes(sessionId, p, maxBytes);
    if (this.sessions.protocol(sessionId) === "scp") return this.scp.readBytes(sessionId, p, maxBytes);
    if (this.sessions.protocol(sessionId) !== "sftp") {
      assertSafeFtpPath(p);
      if (maxBytes <= 0) return Buffer.alloc(0);
      const lease = await this.sessions.acquireFtpClient(sessionId);
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      let total = 0;
      let reachedLimit = false;
      output.on("data", (chunk: Buffer) => {
        if (reachedLimit) return;
        const take = Math.min(chunk.length, maxBytes - total);
        if (take > 0) chunks.push(chunk.subarray(0, take));
        total += take;
        if (total >= maxBytes) {
          reachedLimit = true;
          // FTP has no portable end offset for RETR. Closing only this leased
          // client stops the data socket without dropping the browse session.
          lease.client.close();
          output.destroy();
        }
      });
      let broken = false;
      try {
        await withTimeout(lease.client.downloadTo(output, p), this.timeoutMs, "FTP preview read timed out", () => {
          broken = true;
          lease.client.close();
          output.destroy();
        });
      } catch (err) {
        if (!reachedLimit) {
          broken = true;
          throw err;
        }
      } finally {
        lease.release(broken || reachedLimit);
      }
      return Buffer.concat(chunks);
    }
    const sftp = await this.getBrowseChannel(sessionId);
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;
      const stream = sftp.createReadStream(p, { autoClose: true });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stream.destroy();
        this.sessions.invalidateBrowseChannel?.(sessionId, sftp);
        reject(timeoutError("SFTP readBytes timed out"));
      }, this.timeoutMs);
      timer.unref?.();
      const finishResolve = (buf: Buffer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(buf);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      stream.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= maxBytes) {
          stream.destroy();
          finishResolve(Buffer.concat(chunks).subarray(0, maxBytes));
        }
      });
      stream.on("end", () => finishResolve(Buffer.concat(chunks)));
      stream.on("error", (err: Error) => finishReject(err));
    });
  }
}
