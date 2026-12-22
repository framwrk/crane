import type { DirListing, Entry } from "@shared/fs/fs.types";
import { type FileInfo, FileType, type Client as FtpClient } from "basic-ftp";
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

function assertSafeFtpPath(path: string): void {
  if (/[\r\n]/.test(path)) throw new Error("Invalid FTP path");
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
      return withTimeout(fn(ftp), this.timeoutMs, `FTP ${label} timed out`, () => ftp.close());
    });
    this.tail = operation.catch(() => {});
    return operation;
  }

  async list(dirPath: string): Promise<DirListing> {
    assertSafeFtpPath(dirPath);
    const entries = await this.run("list", (ftp) => ftp.list(dirPath));
    return { path: dirPath, entries: entries.map((entry) => ftpEntry(dirPath, entry)), availBytes: null };
  }

  async stat(p: string): Promise<Entry> {
    assertSafeFtpPath(p);
    if (p === "/") {
      return { name: "/", path: "/", kind: "dir", size: 0, mtimeMs: 0, mode: 0o040755, hidden: false };
    }
    const slash = p.lastIndexOf("/");
    const parent = slash <= 0 ? "/" : p.slice(0, slash);
    const name = p.slice(slash + 1);
    const found = await this.run("stat", async (ftp) => (await ftp.list(parent)).find((entry) => entry.name === name));
    if (!found) throw remoteError("ENOENT", `Remote path not found: ${p}`);
    return ftpEntry(parent, found);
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
    await this.run("mkdir", (ftp) => ftp.ensureDir(p));
  }

  async rename(from: string, to: string): Promise<void> {
    assertSafeFtpPath(from);
    assertSafeFtpPath(to);
    if (await this.exists(to)) throw alreadyExists(to);
    await this.run("rename", (ftp) => ftp.rename(from, to));
  }

  async remove(p: string): Promise<void> {
    const entry = await this.stat(p);
    await this.run("remove", async (ftp) => {
      if (entry.kind === "dir") await ftp.removeDir(p);
      else await ftp.remove(p);
    });
  }

  async chmod(p: string, mode: number): Promise<void> {
    assertSafeFtpPath(p);
    await this.run("chmod", (ftp) => ftp.send(`SITE CHMOD ${(mode & 0o7777).toString(8)} ${p}`));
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
        throw err;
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
      const entries = await withTimeout(client.list(dir), this.timeoutMs, `FTP list timed out for ${dir}`, () =>
        client.close(),
      );
      return entries.map((info) => ftpEntry(dir, info));
    };
    let broken = false;
    try {
      return await sumFolder(p, list, (err) => client.closed || isTimeout(err));
    } catch (err) {
      broken = client.closed || isTimeout(err);
      throw err;
    } finally {
      release(broken);
    }
  }
}
