import type { DirListing, Entry } from "@shared/fs/fs.types";
import {
  WEBDAV_DIR_MODE,
  WEBDAV_FILE_MODE,
  type WebDavConnection,
  type WebDavResource,
  isConnectivityError,
  normalizePath,
  webdavError,
} from "./webdav-client";
import { alreadyExists, sumFolder } from "../remote-files/remote-files.utils";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { SessionManager } from "../sftp/session-manager";

export function webdavEntry(resource: WebDavResource): Entry {
  const name = resource.path === "/" ? "/" : resource.path.slice(resource.path.lastIndexOf("/") + 1);
  return {
    name,
    path: resource.path,
    kind: resource.isDir ? "dir" : "file",
    size: resource.size,
    mtimeMs: resource.mtimeMs,
    mode: resource.isDir ? WEBDAV_DIR_MODE : WEBDAV_FILE_MODE,
    hidden: name.startsWith("."),
  };
}

export async function listWebDav(connection: WebDavConnection, dirPath: string): Promise<Entry[]> {
  const dir = normalizePath(dirPath);
  const resources = await connection.propfind(dir, 1, true);
  return resources.filter((resource) => resource.path !== dir).map(webdavEntry);
}

export async function statWebDav(connection: WebDavConnection, p: string): Promise<Entry> {
  const path = normalizePath(p);
  const resources = await connection.propfind(path, 0, path === "/");
  const resource = resources.find((r) => r.path === path) ?? resources[0];
  if (!resource) throw webdavError("ENOENT", `Not found: ${path}`);
  return webdavEntry({ ...resource, path });
}

export async function statWebDavOrNull(connection: WebDavConnection, p: string): Promise<Entry | null> {
  try {
    return await statWebDav(connection, p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export async function mkdirWebDav(connection: WebDavConnection, p: string): Promise<void> {
  try {
    await connection.expectOk("MKCOL", p, { dir: true });
  } catch (err) {
    // 405 is MKCOL's answer for a path that is taken, or a server that never allows it.
    if ((err as { status?: number }).status === 405 && (await statWebDavOrNull(connection, p))) throw alreadyExists(p);
    throw err;
  }
}

export async function moveWebDav(
  connection: WebDavConnection,
  from: string,
  to: string,
  options: { dir: boolean; overwrite: boolean },
): Promise<void> {
  await connection.expectOk("MOVE", from, {
    dir: options.dir,
    headers: { Destination: connection.url(to, options.dir), Overwrite: options.overwrite ? "T" : "F" },
  });
}

export async function copyWebDav(
  connection: WebDavConnection,
  from: string,
  to: string,
  options: { overwrite: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  await connection.expectOk("COPY", from, {
    dir: false,
    headers: { Destination: connection.url(to, false), Overwrite: options.overwrite ? "T" : "F" },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function removeWebDav(connection: WebDavConnection, p: string): Promise<void> {
  const entry = await statWebDav(connection, p);
  if (entry.path === "/") throw webdavError("EINVAL", "Cannot delete the server folder Crane is connected to");
  await connection.expectOk("DELETE", entry.path, { dir: entry.kind === "dir" });
}

export function sumWebDav(connection: WebDavConnection, root: string): Promise<number> {
  return sumFolder(
    normalizePath(root),
    (dir) => listWebDav(connection, dir),
    (err) => connection.closed || isConnectivityError(err),
  );
}

export async function readWebDavBytes(connection: WebDavConnection, p: string, maxBytes: number): Promise<Buffer> {
  if (maxBytes <= 0) return Buffer.alloc(0);
  const stream = await connection.openRead(p, { end: maxBytes - 1 });
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
    total += (chunk as Buffer).length;
    if (total >= maxBytes) break;
  }
  stream.destroy();
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

export class WebDavFiles implements RemoteFileAdapter {
  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private async run<T>(fn: (connection: WebDavConnection) => Promise<T>): Promise<T> {
    const connection = this.sessions.webdavConnection(this.sessionId);
    try {
      return await fn(connection);
    } catch (err) {
      this.sessions.noteWebDavFailure(this.sessionId, err);
      throw err;
    }
  }

  async list(dirPath: string): Promise<DirListing> {
    const path = normalizePath(dirPath);
    return this.run(async (connection) => ({
      path,
      entries: await listWebDav(connection, path),
      availBytes: null,
    }));
  }

  stat(p: string): Promise<Entry> {
    return this.run((connection) => statWebDav(connection, p));
  }

  mkdir(p: string): Promise<void> {
    return this.run((connection) => mkdirWebDav(connection, p));
  }

  rename(from: string, to: string): Promise<void> {
    return this.run(async (connection) => {
      if (await statWebDavOrNull(connection, to)) {
        throw webdavError("EEXIST", `"${to.slice(to.lastIndexOf("/") + 1)}" already exists`);
      }
      const source = await statWebDav(connection, from);
      await moveWebDav(connection, from, to, { dir: source.kind === "dir", overwrite: false });
    });
  }

  remove(p: string): Promise<void> {
    return this.run((connection) => removeWebDav(connection, p));
  }

  readBytes(p: string, maxBytes: number): Promise<Buffer> {
    return this.run((connection) => readWebDavBytes(connection, p, maxBytes));
  }

  folderSize(p: string): Promise<number> {
    return this.run((connection) => sumWebDav(connection, p));
  }
}
