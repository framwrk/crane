import { DEFAULT_BROWSE_TIMEOUT_MS, type RemoteFileAdapter, type RemoteFileAdapterFactory } from "./remote-file-adapter";
import type { DirListing, Entry } from "@shared/fs/fs.types";
import { joinRemote, remoteError } from "./remote-files.utils";
import type { ConnectionProtocol } from "@shared/sftp/sftp.types";
import { FtpFiles } from "../ftp/ftp-files";
import { S3Files } from "../s3/s3-files";
import { ScpFiles } from "../scp/scp-files";
import type { SessionManager } from "../sftp/session-manager";
import { SftpFiles } from "../sftp/sftp-files";
import { SmbFiles } from "../smb/smb-files";
import { WebDavFiles } from "../webdav/webdav-files";
import { permissionsNote } from "@shared/sftp/sftp.utils";
import { posix } from "path";

const ftp: RemoteFileAdapterFactory = (...args) => new FtpFiles(...args);
const webdav: RemoteFileAdapterFactory = (sessions, sessionId) => new WebDavFiles(sessions, sessionId);

const ADAPTERS: Record<ConnectionProtocol, RemoteFileAdapterFactory> = {
  sftp: (...args) => new SftpFiles(...args),
  scp: (...args) => new ScpFiles(...args),
  ftp,
  ftps: ftp,
  "ftps-implicit": ftp,
  s3: (sessions, sessionId) => new S3Files(sessions, sessionId),
  smb: (sessions, sessionId) => new SmbFiles(sessions, sessionId),
  webdav,
  webdavs: webdav,
};

/**
 * File operations on any Session, whatever its protocol. The adapter is chosen
 * on a Session's first operation and kept until forgetSession, because some
 * adapters hold state for the Session (FTP queues work on one connection).
 */
export class RemoteFiles {
  private adapters = new Map<string, RemoteFileAdapter>();
  private timeoutMs: number;

  constructor(
    private sessions: SessionManager,
    options?: { timeoutMs?: number },
  ) {
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_BROWSE_TIMEOUT_MS;
  }

  private adapter(sessionId: string): RemoteFileAdapter {
    let adapter = this.adapters.get(sessionId);
    if (!adapter) {
      adapter = ADAPTERS[this.sessions.protocol(sessionId)](this.sessions, sessionId, this.timeoutMs);
      this.adapters.set(sessionId, adapter);
    }
    return adapter;
  }

  async list(sessionId: string, dirPath: string): Promise<DirListing> {
    return this.adapter(sessionId).list(dirPath);
  }

  async stat(sessionId: string, p: string): Promise<Entry> {
    return this.adapter(sessionId).stat(p);
  }

  /** Read up to maxBytes from the start of a file; used for previews. */
  async readBytes(sessionId: string, p: string, maxBytes: number): Promise<Buffer> {
    return this.adapter(sessionId).readBytes(p, maxBytes);
  }

  async mkdir(sessionId: string, p: string): Promise<void> {
    return this.adapter(sessionId).mkdir(p);
  }

  /** Create "untitled folder" (auto-numbered) inside dirPath; returns name. */
  async mkdirUnique(sessionId: string, dirPath: string): Promise<string> {
    const adapter = this.adapter(sessionId);
    const listing = await adapter.list(dirPath);
    const names = new Set(listing.entries.map((entry) => entry.name));
    for (let i = 1; i < 1000; i++) {
      const name = i === 1 ? "untitled folder" : `untitled folder ${i}`;
      if (!names.has(name)) {
        await adapter.mkdir(joinRemote(listing.path, name));
        return name;
      }
    }
    throw new Error("Could not find a free folder name");
  }

  /** Rename; refuses to overwrite an existing destination. */
  async rename(sessionId: string, from: string, to: string): Promise<void> {
    if (isRoot(from) || isRoot(to)) throw remoteError("EINVAL", "The top folder cannot be renamed");
    return this.adapter(sessionId).rename(from, to);
  }

  /**
   * Recursive delete. Symlinks are removed, never followed (§6), so a link to
   * "/" cannot take the server down with it.
   */
  async remove(sessionId: string, p: string): Promise<void> {
    if (isRoot(p)) throw remoteError("EINVAL", "The top folder cannot be deleted");
    return this.adapter(sessionId).remove(p);
  }

  /** Rejects with ENOTSUP where the protocol or the server can't change permissions. */
  async chmod(sessionId: string, p: string, mode: number): Promise<void> {
    const adapter = this.adapter(sessionId);
    if (!adapter.chmod) {
      const note = permissionsNote(this.sessions.protocol(sessionId));
      throw remoteError("ENOTSUP", note ?? "This connection cannot change permissions.");
    }
    return adapter.chmod(p, mode);
  }

  /** Total bytes below a folder. FolderSizes adds caching and queueing. */
  async folderSize(sessionId: string, p: string): Promise<number> {
    return this.adapter(sessionId).folderSize(p);
  }

  /** Drop a Session's adapter once it disconnects. */
  forgetSession(sessionId: string): void {
    this.adapters.delete(sessionId);
  }
}

function isRoot(p: string): boolean {
  return /^\/+$/.test(posix.normalize(p));
}
