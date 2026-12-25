import type { DirListing, Entry } from "@shared/fs/fs.types";
import { FTPError, type FileInfo, FileType, type Client as FtpClient } from "basic-ftp";
import { alreadyExists, isTimeout, joinRemote, remoteError, sumFolder, withTimeout } from "../remote-files/remote-files.utils";
import { PassThrough } from "stream";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "../sftp/session-manager";
import { kindFromMode } from "../../utils/file-mode";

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

export const FTP_ROOT: Entry = { name: "/", path: "/", kind: "dir", size: 0, mtimeMs: 0, mode: 0o040755, hidden: false };

export function assertSafeFtpPath(path: string): void {
  if (/[\r\n]/.test(path)) throw new Error("Invalid FTP path");
}

/** Reply codes for a command the server doesn't know, or won't take in this form. */
const UNSUPPORTED_REPLIES = new Set([500, 502, 504]);

export function isUnsupportedReply(err: unknown): boolean {
  return err instanceof FTPError && UNSUPPORTED_REPLIES.has(err.code);
}

/** FTP gives the cause only as text, so an unfamiliar wording keeps its numeric reply code. */
export function ftpError(err: unknown): unknown {
  // 421 means the server hung up, whatever the reason it gives.
  if (!(err instanceof FTPError) || err.code === 421) return err;
  const code = /permission denied|access is denied/i.test(err.message)
    ? "EACCES"
    : /no such file|not found|cannot find|does(n't| not) exist/i.test(err.message)
      ? "ENOENT"
      : /not a directory/i.test(err.message)
        ? "ENOTDIR"
        : /file exists|already exists/i.test(err.message)
          ? "EEXIST"
          : null;
  return code ? remoteError(code, err.message) : err;
}

/** The server turned down this one path and said so, so the connection is fine to use again. */
export function isFtpRefusal(err: unknown): boolean {
  // 530 is about the login, not the path.
  if (err instanceof FTPError) return err.code >= 500 && err.code !== 530;
  return ["EACCES", "ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");
}

/** pure-ftpd hangs up when the current folder is deleted, so never stay in one. */
export async function leaveFtpFolder(ftp: FtpClient): Promise<void> {
  await ftp.sendIgnoringError("CWD /");
}

/**
 * Servers may answer LIST for a missing or unreadable folder with an empty
 * listing, and for a file with that file. Entering the folder tells them apart.
 */
export async function listFtp(ftp: FtpClient, dir: string): Promise<Entry[]> {
  try {
    const infos = await ftp.list(dir);
    if (infos.length === 0 || (infos.length === 1 && infos[0].name.includes("/"))) {
      await ftp.cd(dir);
      await leaveFtpFolder(ftp);
    }
    return infos.map((info) => ftpEntry(dir, info));
  } catch (err) {
    throw ftpError(err);
  }
}

/** FTP has no stat of its own, so this looks for `p` in its parent's listing. */
export async function statFtpOrNull(ftp: FtpClient, p: string): Promise<Entry | null> {
  if (p === "/") return FTP_ROOT;
  const slash = p.lastIndexOf("/");
  const parent = p.slice(0, slash) || "/";
  const name = p.slice(slash + 1);
  try {
    return (await listFtp(ftp, parent)).find((entry) => entry.name === name) ?? null;
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // Some servers refuse without saying why. A parent that isn't there means p isn't either.
    if (err instanceof FTPError && isFtpRefusal(err) && (await statFtpOrNull(ftp, parent)) === null) return null;
    throw err;
  }
}

/** Browsing over the Session's one browse connection, which runs a single command at a time. */
export class FtpFiles implements RemoteFileAdapter {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private sessions: SessionManager,
    private sessionId: string,
    private timeoutMs: number,
  ) {}

  /** Queue `fn` behind earlier work on the browse connection. */
  private run<T>(label: string, fn: (client: FtpClient) => Promise<T>): Promise<T> {
    const operation = this.tail.then(() => {
      const ftp = this.sessions.browseFtpClient(this.sessionId);
      return withTimeout(fn(ftp), this.timeoutMs, `FTP ${label} timed out`, () => ftp.close()).catch((err: unknown) => {
        throw ftpError(err);
      });
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  async list(dirPath: string): Promise<DirListing> {
    assertSafeFtpPath(dirPath);
    return { path: dirPath, entries: await this.run("list", (ftp) => listFtp(ftp, dirPath)), availBytes: null };
  }

  async stat(p: string): Promise<Entry> {
    assertSafeFtpPath(p);
    if (p === "/") return FTP_ROOT;
    const found = await this.run("stat", (ftp) => statFtpOrNull(ftp, p));
    if (!found) throw remoteError("ENOENT", `Remote path not found: ${p}`);
    return found;
  }

  private async exists(p: string): Promise<boolean> {
    try {
      await this.stat(p);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  async mkdir(p: string): Promise<void> {
    assertSafeFtpPath(p);
    try {
      await this.run("mkdir", (ftp) => ftp.send(`MKD ${p}`));
    } catch (err) {
      // Some servers refuse without saying why.
      if (err instanceof FTPError && (await this.exists(p).catch(() => false))) throw alreadyExists(p);
      throw (err as NodeJS.ErrnoException).code === "EEXIST" ? alreadyExists(p) : err;
    }
  }

  async rename(from: string, to: string): Promise<void> {
    assertSafeFtpPath(from);
    assertSafeFtpPath(to);
    if (await this.exists(to)) throw alreadyExists(to);
    await this.run("rename", (ftp) => ftp.rename(from, to));
  }

  async remove(p: string): Promise<void> {
    const entry = await this.stat(p);
    if (entry.kind === "dir") await this.removeTree(p);
    else await this.run("remove", (ftp) => ftp.remove(p));
  }

  /**
   * One queued step per file, so a big folder isn't held to a single timeout
   * and browsing gets its turn in between.
   */
  private async removeTree(dir: string): Promise<void> {
    // An unreadable folder may list as empty; removing it then fails with the reason.
    const entries = await this.run("remove", (ftp) => ftp.list(dir));
    for (const entry of entries.map((info) => ftpEntry(dir, info))) {
      if (entry.kind === "dir") await this.removeTree(entry.path);
      else await this.run("remove", (ftp) => ftp.remove(entry.path));
    }
    await this.run("remove", (ftp) => ftp.removeEmptyDir(dir));
  }

  async chmod(p: string, mode: number): Promise<void> {
    assertSafeFtpPath(p);
    try {
      await this.run("chmod", (ftp) => ftp.send(`SITE CHMOD ${(mode & 0o7777).toString(8)} ${p}`));
    } catch (err) {
      if (isUnsupportedReply(err)) throw remoteError("ENOTSUP", "This FTP server cannot change permissions.");
      throw err;
    }
  }

  async readBytes(p: string, maxBytes: number): Promise<Buffer> {
    assertSafeFtpPath(p);
    if (maxBytes <= 0) return Buffer.alloc(0);
    const lease = await this.sessions.acquireFtpClient(this.sessionId);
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
        lease.client.close();
        output.destroy();
      });
    } catch (err) {
      if (!reachedLimit) {
        broken = true;
        throw ftpError(err);
      }
    } finally {
      lease.release(broken || reachedLimit);
    }
    return Buffer.concat(chunks);
  }

  /** Walks on its own connection, so browsing stays usable meanwhile. */
  async folderSize(p: string): Promise<number> {
    assertSafeFtpPath(p);
    const { client, release } = await this.sessions.acquireFtpClient(this.sessionId);
    const list = async (dir: string): Promise<Entry[]> => {
      // An empty subfolder needs no second look: unreadable ones add nothing anyway.
      const entries = dir === p ? listFtp(client, dir) : client.list(dir).then((infos) => infos.map((i) => ftpEntry(dir, i)));
      return withTimeout(entries, this.timeoutMs, `FTP list timed out for ${dir}`, () => client.close());
    };
    let broken = false;
    try {
      return await sumFolder(p, list, (err) => client.closed || isTimeout(err));
    } catch (err) {
      broken = client.closed || isTimeout(err);
      throw ftpError(err);
    } finally {
      release(broken);
    }
  }
}
