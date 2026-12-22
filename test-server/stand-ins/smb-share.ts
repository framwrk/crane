import { PassThrough, type Readable, Writable } from "node:stream";
import type { SmbDirent, SmbLike } from "../../src/main/services/smb/smb-client";

export function statusError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** One in-memory share named "Public". */
export class FakeSmb implements SmbLike {
  readonly dirs = new Set<string>(["Public"]);
  readonly files = new Map<string, Buffer>();
  /** Folders that exist but refuse to be listed. */
  readonly locked = new Set<string>();
  readonly calls: string[] = [];

  private parent(path: string): string {
    return path.slice(0, path.lastIndexOf("/"));
  }

  private exists(path: string): boolean {
    return this.dirs.has(path) || this.files.has(path);
  }

  private children(path: string): string[] {
    return [...this.dirs, ...this.files.keys()].filter((child) => child.includes("/") && this.parent(child) === path);
  }

  async readdir(path: string): Promise<SmbDirent[]> {
    this.calls.push(`readdir ${path}`);
    if (!this.dirs.has(path)) throw statusError("ENOENT");
    if (this.locked.has(path)) throw statusError("EACCES");
    return this.children(path).map((child) => {
      const isDir = this.dirs.has(child);
      return {
        name: child.slice(child.lastIndexOf("/") + 1),
        size: this.files.get(child)?.length ?? 0,
        mtime: new Date(1_700_000_000_000),
        isDirectory: () => isDir,
      };
    });
  }

  async stat(path: string): Promise<{ size: number; mtime: Date; isDirectory: boolean }> {
    if (!this.exists(path)) throw statusError("ENOENT");
    return { size: this.files.get(path)?.length ?? 0, mtime: new Date(1_700_000_000_000), isDirectory: this.dirs.has(path) };
  }

  async mkdir(path: string): Promise<void> {
    this.calls.push(`mkdir ${path}`);
    if (this.exists(path)) throw statusError("EEXIST");
    if (!this.dirs.has(this.parent(path))) throw statusError("ENOENT");
    this.dirs.add(path);
  }

  async rmdir(path: string): Promise<void> {
    this.calls.push(`rmdir ${path}`);
    if (this.children(path).length > 0) throw statusError("ENOTEMPTY");
    this.dirs.delete(path);
  }

  async rm(path: string): Promise<void> {
    this.calls.push(`rm ${path}`);
    if (!this.files.delete(path)) throw statusError("ENOENT");
  }

  async rename(from: string, to: string, options?: { replace?: boolean }): Promise<void> {
    this.calls.push(`rename ${from} ${to}${options?.replace ? " replace" : ""}`);
    if (this.exists(to) && !options?.replace) throw statusError("EEXIST");
    if (!this.exists(from)) throw statusError("ENOENT");
    const moved = (path: string): string | null =>
      path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : null;
    for (const [path, body] of [...this.files]) {
      const next = moved(path);
      if (next === null) continue;
      this.files.delete(path);
      this.files.set(next, body);
    }
    for (const path of [...this.dirs]) {
      const next = moved(path);
      if (next === null) continue;
      this.dirs.delete(path);
      this.dirs.add(next);
    }
  }

  createReadStream(path: string): Readable {
    const stream = new PassThrough();
    const body = this.files.get(path);
    if (body === undefined) queueMicrotask(() => stream.destroy(statusError("ENOENT")));
    else stream.end(body);
    return stream;
  }

  createWriteStream(path: string): Writable {
    const chunks: Buffer[] = [];
    return new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        chunks.push(chunk);
        callback();
      },
      final: (callback) => {
        this.files.set(path, Buffer.concat(chunks));
        callback();
      },
    });
  }

  async close(): Promise<void> {
    this.calls.push("close");
  }
}
