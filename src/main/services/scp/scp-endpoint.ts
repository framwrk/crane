import type {
  CopyFileOptions,
  EndpointStat,
  ReadOptions,
  TransferEndpoint,
  TransferWriteStream,
  WriteOptions,
} from "../transfer/transfer-endpoint";
import {
  chmodScript,
  copyFileScript,
  mkdirpScript,
  removeFileScript,
  replaceScript,
  scpError,
  touchScript,
} from "./scp-shell";
import { listScp, statScpOrNull } from "./scp-files";
import type { Readable } from "stream";
import type { ScpConnection } from "./scp-client";
import type { SessionManager } from "../sftp/session-manager";
import { endpointStat } from "../transfer/transfer-endpoint.utils";

const META_TIMEOUT_MS = 20_000;
const COPY_TIMEOUT_MS = 120_000;

/** SCP has no offsets: every transfer streams the whole file, so retries restart at byte 0. */
export class ScpEndpoint implements TransferEndpoint {
  supportsRanges = false;
  writesMeta = true;

  constructor(
    private sessions: SessionManager,
    private sessionId: string,
  ) {}

  private get connection(): ScpConnection {
    return this.sessions.scpConnection(this.sessionId);
  }

  private async run(script: string, what: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    await this.connection.run(script, what, META_TIMEOUT_MS, signal);
  }

  async statOrNull(p: string): Promise<EndpointStat | null> {
    const stat = await statScpOrNull(this.connection, p, META_TIMEOUT_MS);
    return stat && endpointStat(stat);
  }

  async listEntries(dir: string): Promise<{ name: string; stat: EndpointStat }[]> {
    return (await listScp(this.connection, dir, META_TIMEOUT_MS)).map(({ name, stat }) => ({ name, stat: endpointStat(stat) }));
  }

  async mkdirp(p: string): Promise<void> {
    await this.run(mkdirpScript(p), "Could not create the folder");
  }

  async createReadStream(p: string, options: ReadOptions = {}): Promise<Readable> {
    if (options.start) throw scpError("ENOTSUP", "SCP transfers do not resume mid-file");
    return this.connection.openSource(p, {
      ...(options.end !== undefined ? { limit: options.end + 1 } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async createWriteStream(p: string, mode?: number, options: WriteOptions = {}): Promise<TransferWriteStream> {
    if (options.start) throw scpError("ENOTSUP", "SCP transfers do not resume mid-file");
    if (options.size === undefined) throw scpError("EINVAL", "SCP uploads need the file size up front");
    return this.connection.openSink(p, {
      size: options.size,
      mode: options.meta?.mode ?? mode ?? 0o644,
      ...(options.meta ? { mtimeMs: options.meta.mtimeMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async setMeta(p: string, meta: { mtimeMs: number; mode?: number }): Promise<void> {
    const script = `set -e\n${touchScript(p, meta.mtimeMs)}${meta.mode != null ? chmodScript(p, meta.mode) : ""}`;
    await this.run(script, "Could not set file info");
  }

  async copyFile(sourcePath: string, destPartPath: string, options: CopyFileOptions = {}): Promise<boolean> {
    options.signal?.throwIfAborted();
    const script = copyFileScript(sourcePath, destPartPath, {
      mode: options.mode ?? 0o600,
      ...(options.meta ? { meta: options.meta } : {}),
    });
    await this.connection.run(script, "Could not copy the file", COPY_TIMEOUT_MS, options.signal);
    return true;
  }

  async renameReplacing(from: string, to: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    options.signal?.throwIfAborted();
    await this.run(replaceScript(from, to), "Could not replace the file", options.signal);
  }

  async removeFile(p: string): Promise<void> {
    await this.run(removeFileScript(p), "Could not remove the staged file");
  }

  dispose(): void {
    // Each operation opens and closes its own exec channel.
  }
}
