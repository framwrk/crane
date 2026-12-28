import type {
  EndpointStat,
  ReadOptions,
  TransferEndpoint,
  TransferWriteStream,
  WriteOptions,
} from "../transfer/transfer-endpoint";
import { type SmbConnection, normalizePath, smbError } from "./smb-client";
import { abortWith, endpointStat, limitBytes, makeFolders } from "../transfer/transfer-endpoint.utils";
import { listSmb, mkdirSmb, statSmbOrNull } from "./smb-files";
import { smbPipelinedLeadBytes, smbPipelinedReadLength, smbPipelinedReadWindow } from "./pipelined-streams";
import { Readable } from "stream";
import type { SessionManager } from "../sftp/session-manager";
import { transferRateLimiter } from "../transfer/transfer-rate-limiter";

/** Active paced SMB read streams sharing the read-ahead budget. */
let activePacedSmbReads = 0;

export class SmbEndpoint implements TransferEndpoint {
  supportsRanges = false;
  writesMeta = false;

  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private async run<T>(fn: (connection: SmbConnection) => Promise<T>): Promise<T> {
    const connection = this.sessions.smbConnection(this.sessionId);
    try {
      return await fn(connection);
    } catch (err) {
      this.sessions.noteSmbFailure(this.sessionId, err);
      throw err;
    }
  }

  statOrNull(p: string): Promise<EndpointStat | null> {
    return this.run(async (connection) => {
      const entry = await statSmbOrNull(connection, p);
      return entry && endpointStat(entry);
    });
  }

  listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    return this.run(async (connection) =>
      (await listSmb(connection, dir)).map((entry) => ({ name: entry.name, stat: endpointStat(entry) })),
    );
  }

  mkdirp(p: string): Promise<void> {
    return this.run((connection) =>
      makeFolders(
        normalizePath(p),
        (path) => statSmbOrNull(connection, path),
        (path) => mkdirSmb(connection, path),
      ),
    );
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    options.signal?.throwIfAborted();
    if (options.start) throw smbError("ENOTSUP", "SMB transfers do not resume mid-file");
    const connection = this.sessions.smbConnection(this.sessionId);
    if (!connection.supportsPipelining) {
      const source = connection.openRead(p);
      const stream = options.end === undefined ? source : Readable.from(limitBytes(source, options.end + 1));
      abortWith(stream, options.signal);
      return stream;
    }
    const paced = options.paced === true;
    const stream = await this.run((conn) =>
      conn.openReadStream(p, {
        end: options.end,
        signal: options.signal,
        window: paced ? () => smbPipelinedReadWindow(transferRateLimiter.rate, activePacedSmbReads) : undefined,
        readLength: paced ? () => smbPipelinedReadLength(transferRateLimiter.rate, activePacedSmbReads) : undefined,
        leadBytes: paced ? () => smbPipelinedLeadBytes(transferRateLimiter.rate, activePacedSmbReads) : undefined,
      }),
    );
    if (paced) {
      activePacedSmbReads++;
      let released = false;
      const release = (): void => {
        if (released) return;
        released = true;
        activePacedSmbReads = Math.max(0, activePacedSmbReads - 1);
        options.signal?.removeEventListener("abort", release);
      };
      stream.once("close", release);
      stream.once("error", release);
      options.signal?.addEventListener("abort", release, { once: true });
    }
    abortWith(stream, options.signal);
    return stream;
  }

  async createWriteStream(p: string, _mode?: number, options: WriteOptions = {}): Promise<TransferWriteStream> {
    options.signal?.throwIfAborted();
    if (options.start) throw smbError("ENOTSUP", "SMB transfers do not resume mid-file");
    const connection = this.sessions.smbConnection(this.sessionId);
    const stream = connection.supportsPipelining
      ? await this.run((conn) => conn.openWriteStream(p, { signal: options.signal }))
      : connection.openWrite(p);
    abortWith(stream, options.signal);
    return stream;
  }

  setMeta(): Promise<void> {
    return Promise.resolve();
  }

  renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    return this.run((connection) => {
      options.signal?.throwIfAborted();
      return connection.run((client) => {
        options.signal?.throwIfAborted();
        // smb3-client awaits its tree lookup and open before sending SET_INFO;
        // it exports no lower-level rename or file id, so an abort after this
        // check can still commit inside the library.
        return client.rename(connection.path(from), connection.path(to), { replace: true });
      });
    });
  }

  removeFile(p: string): Promise<void> {
    return this.run(async (connection) => {
      try {
        await connection.run((client) => client.rm(connection.path(p)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    });
  }

  dispose(): void {
    // The SMB connection belongs to the session, not to one queue job.
  }
}
