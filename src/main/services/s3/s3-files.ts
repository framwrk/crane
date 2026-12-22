import type { DirListing, Entry } from "@shared/fs/fs.types";
import {
  type S3Like,
  type S3Target,
  createFolder,
  listDirectory,
  readObjectBytes,
  removePath,
  renamePath,
  statKey,
  sumPrefixBytes,
} from "./s3-ops";
import { S3_DIR_MODE, S3_FILE_MODE, normalizePath } from "./s3-path";
import { normalizeS3Error, publicS3Error } from "./s3-client";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "../sftp/session-manager";
import { remoteError } from "../remote-files/remote-files.utils";

function dirEntry(path: string): Entry {
  const name = path === "/" ? "/" : path.slice(path.lastIndexOf("/") + 1);
  return { name, path, kind: "dir", size: 0, mtimeMs: 0, mode: S3_DIR_MODE, hidden: name.startsWith(".") };
}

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
    return this.run(async (client, target) => {
      const stat = await statKey(client, target, p);
      const path = normalizePath(p);
      if (stat.kind === "dir") return { ...dirEntry(path), mtimeMs: stat.mtimeMs };
      const name = path.slice(path.lastIndexOf("/") + 1);
      return {
        name,
        path,
        kind: "file",
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mode: S3_FILE_MODE,
        hidden: name.startsWith("."),
      };
    });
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
