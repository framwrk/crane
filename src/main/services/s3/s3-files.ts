import type { DirListing, Entry } from "@shared/fs/fs.types";
import {
  type S3Like,
  type S3Target,
  createFolder,
  listDirectory,
  readObjectBytes,
  removePath,
  renamePath,
  s3Entry,
  statKey,
  sumPrefixBytes,
} from "./s3-ops";
import { normalizeS3Error, publicS3Error } from "./s3-client";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "../sftp/session-manager";
import { normalizePath } from "./s3-path";
import { remoteError } from "../remote-files/remote-files.utils";

export class S3Files implements RemoteFileAdapter {
  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private async run<T>(fn: (client: S3Like, target: S3Target) => Promise<T>): Promise<T> {
    const { client, target } = this.sessions.s3Session(this.sessionId);
    try {
      return await fn(client, target);
    } catch (err) {
      const normalized = normalizeS3Error(err);
      this.sessions.noteS3Failure(this.sessionId, normalized);
      throw publicS3Error(normalized);
    }
  }

  async list(dirPath: string): Promise<DirListing> {
    try {
      return await this.run(async (client, target) => {
        const listing = await listDirectory(client, target, dirPath);
        return { path: listing.path, entries: [...listing.dirs, ...listing.files], availBytes: null };
      });
    } catch (err) {
      throw publicS3Error(err);
    }
  }

  async stat(p: string): Promise<Entry> {
    return this.run(async (client, target) => s3Entry(normalizePath(p), await statKey(client, target, p)));
  }

  async mkdir(p: string): Promise<void> {
    await this.run((client, target) => createFolder(client, target, p));
  }

  async rename(from: string, to: string): Promise<void> {
    await this.run((client, target) => renamePath(client, target, from, to));
  }

  async remove(p: string): Promise<void> {
    const removed = await this.run((client, target) => removePath(client, target, p));
    if (!removed) throw remoteError("ENOENT", `Remote path not found: ${p}`);
  }

  async readBytes(p: string, maxBytes: number): Promise<Buffer> {
    return this.run(async (client, target) => (await readObjectBytes(client, target, p, maxBytes)).data);
  }

  async folderSize(p: string): Promise<number> {
    return this.run((client, target) => sumPrefixBytes(client, target, p));
  }
}
