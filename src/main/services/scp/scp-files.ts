import type { DirListing, Entry } from "@shared/fs/fs.types";
import {
  type RawStat,
  chmodScript,
  entryFrom,
  listScript,
  mkdirScript,
  parseListing,
  parseStat,
  removeTreeScript,
  renameScript,
  scpError,
  statScript,
} from "./scp-shell";
import { alreadyExists, isTimeout, joinRemote, sumFolder } from "../remote-files/remote-files.utils";
import type { RemoteFileAdapter } from "../remote-files/remote-file-adapter";
import type { ScpConnection } from "./scp-client";
import type { SessionManager } from "../sftp/session-manager";
import { kindFromMode } from "../../utils/file-mode";

export async function listScp(
  connection: ScpConnection,
  dir: string,
  timeoutMs?: number,
): Promise<{ name: string; stat: RawStat }[]> {
  const { stdout, stderr } = await connection.run(listScript(dir, connection.dialect), "Could not list the folder", timeoutMs);
  const entries = parseListing(stdout, connection.dialect);
  const expected = stdout.toString("utf8").split("\0").indexOf("");
  // A missing stat record is fine only when the entry vanished mid-listing.
  if (entries.length < expected && stderr.trim() && !/no such file/i.test(stderr)) {
    throw scpError("EIO", `Could not list the folder: ${stderr.trim().split("\n").at(-1)}`);
  }
  return entries;
}

export async function statScpOrNull(connection: ScpConnection, path: string, timeoutMs?: number): Promise<RawStat | null> {
  try {
    const { stdout } = await connection.run(statScript(path, connection.dialect), "Could not read file info", timeoutMs);
    return parseStat(stdout, path, connection.dialect);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Links count at their own size, so this needs the raw lstat values rather than browsing entries. */
export function sumScp(connection: ScpConnection, root: string, timeoutMs?: number): Promise<number> {
  const list = async (dir: string): Promise<Pick<Entry, "kind" | "path" | "size">[]> =>
    (await listScp(connection, dir, timeoutMs)).map(({ name, stat }) => ({
      kind: kindFromMode(stat.mode),
      path: joinRemote(dir, name),
      size: stat.size,
    }));
  return sumFolder(root, list, (err) => connection.closed || isTimeout(err));
}

export class ScpFiles implements RemoteFileAdapter {
  constructor(
    private sessions: SessionManager,
    private sessionId: string,
    private timeoutMs: number,
  ) {}

  private connection(): ScpConnection {
    return this.sessions.scpConnection(this.sessionId);
  }

  async list(dirPath: string): Promise<DirListing> {
    const entries = (await listScp(this.connection(), dirPath)).map(({ name, stat }) => entryFrom(dirPath, name, stat));
    return { path: dirPath, entries, availBytes: null };
  }

  async stat(p: string): Promise<Entry> {
    const stat = await statScpOrNull(this.connection(), p);
    if (!stat) throw scpError("ENOENT", `Remote path not found: ${p}`);
    if (p === "/") return { ...entryFrom("/", "/", stat), path: "/" };
    const slash = p.lastIndexOf("/");
    return entryFrom(p.slice(0, slash) || "/", p.slice(slash + 1), stat);
  }

  async mkdir(p: string): Promise<void> {
    await this.connection().run(mkdirScript(p), "Could not create the folder");
  }

  async rename(from: string, to: string): Promise<void> {
    try {
      await this.connection().run(renameScript(from, to), "Could not rename");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        throw alreadyExists(to);
      }
      throw err;
    }
  }

  async remove(p: string): Promise<void> {
    await this.connection().run(removeTreeScript(p), "Could not delete");
  }

  async chmod(p: string, mode: number): Promise<void> {
    await this.connection().run(chmodScript(p, mode), "Could not change permissions");
  }

  async readBytes(p: string, maxBytes: number): Promise<Buffer> {
    if (maxBytes <= 0) return Buffer.alloc(0);
    const stream = await this.connection().openSource(p, { limit: maxBytes });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  folderSize(p: string): Promise<number> {
    return sumScp(this.connection(), p, this.timeoutMs);
  }
}
