import type {
  CopyFileOptions,
  EndpointStat,
  ReadOptions,
  TransferEndpoint,
  TransferWriteStream,
  WriteOptions,
} from "../transfer/transfer-endpoint";
import { WEBDAV_STREAM_TIMEOUT_MS, type WebDavConnection, normalizePath, webdavError } from "./webdav-client";
import { abortWith, endpointStat, limitBytes, makeFolders } from "../transfer/transfer-endpoint.utils";
import { copyWebDav, listWebDav, mkdirWebDav, moveWebDav, statWebDavOrNull } from "./webdav-files";
import { Readable } from "stream";
import type { SessionManager } from "../sftp/session-manager";

export class WebDavEndpoint implements TransferEndpoint {
  supportsRanges = false;
  writesMeta = false;
  private copySupported = true;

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

  statOrNull(p: string): Promise<EndpointStat | null> {
    return this.run(async (connection) => {
      const entry = await statWebDavOrNull(connection, p);
      return entry && endpointStat(entry);
    });
  }

  listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    return this.run(async (connection) =>
      (await listWebDav(connection, dir)).map((entry) => ({ name: entry.name, stat: endpointStat(entry) })),
    );
  }

  mkdirp(p: string): Promise<void> {
    return this.run((connection) =>
      makeFolders(
        normalizePath(p),
        (path) => statWebDavOrNull(connection, path),
        (path) => mkdirWebDav(connection, path),
      ),
    );
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    options.signal?.throwIfAborted();
    if (options.start) throw webdavError("ENOTSUP", "WebDAV transfers do not resume mid-file");
    const end = options.end;
    const source = await this.run((connection) => connection.openRead(p, end === undefined ? undefined : { end }));
    const stream = end === undefined ? source : Readable.from(limitBytes(source, end + 1));
    abortWith(stream, options.signal);
    return stream;
  }

  async createWriteStream(p: string, _mode?: number, options: WriteOptions = {}): Promise<TransferWriteStream> {
    options.signal?.throwIfAborted();
    if (options.start) throw webdavError("ENOTSUP", "WebDAV transfers do not resume mid-file");
    const stream = this.sessions.webdavConnection(this.sessionId).openWrite(p);
    stream.once("error", (err) => this.sessions.noteWebDavFailure(this.sessionId, err));
    abortWith(stream, options.signal);
    return stream;
  }

  setMeta(): Promise<void> {
    return Promise.resolve();
  }

  async copyFile(sourcePath: string, destPartPath: string, options: CopyFileOptions = {}): Promise<boolean> {
    if (!this.copySupported) return false;
    options.signal?.throwIfAborted();
    try {
      await this.run((connection) =>
        copyWebDav(connection, sourcePath, destPartPath, {
          overwrite: true,
          timeoutMs: WEBDAV_STREAM_TIMEOUT_MS,
          signal: options.signal,
        }),
      );
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status;
      const code = (err as NodeJS.ErrnoException).code;
      if (status === 405 || status === 501 || code === "ENOTSUP") {
        this.copySupported = false;
        return false;
      }
      throw err;
    }
  }

  renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    return this.run((connection) => {
      options.signal?.throwIfAborted();
      return moveWebDav(connection, from, to, { dir: false, overwrite: true });
    });
  }

  removeFile(p: string): Promise<void> {
    return this.run(async (connection) => {
      try {
        await connection.expectOk("DELETE", p);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    });
  }

  dispose(): void {
    // The WebDAV connection belongs to the session, not to one queue job.
  }
}
