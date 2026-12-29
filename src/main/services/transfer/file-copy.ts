import { type Readable, Transform } from "stream";
import type { TransferEndpoint, TransferWriteStream } from "./transfer-endpoint";
import { TransferIntegrityError, digestEndpoint } from "./transfer-verification";
import { type TransferRateLimiter, createThrottle } from "./transfer-rate-limiter";
import { createHash, randomUUID } from "crypto";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import { pipeline } from "stream/promises";

/** Up to this size a file may share a multiplexed channel instead of holding its own. */
export const SMALL_FILE_THRESHOLD = 256 * 1024;
/** From this size a file is checkpointed and may be copied in parallel ranges. */
const CHUNK_THRESHOLD = 16 * 1024 * 1024;
const MIN_PARALLEL_RANGE_BYTES = 4 * 1024 * 1024;

const STAGING_NAME = new RegExp(
  `^\\.crane-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}${PART_SUFFIX.replace(".", "\\.")}$`,
  "i",
);

/** True for a name this module gives its staging files. */
export function isStagingName(name: string): boolean {
  return STAGING_NAME.test(name);
}

/** A new staging path in the same folder as the final file, so the last step is a rename. */
function stagingPathFor(finalPath: string): string {
  return `${finalPath.slice(0, finalPath.lastIndexOf("/") + 1)}.crane-${randomUUID()}${PART_SUFFIX}`;
}

/** True for an error that means the channel or connection died, not that the file cannot be copied. */
export function isChannelError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return (
    [
      "ENOTCONN",
      "ETIMEDOUT",
      "ECONNRESET",
      "ECONNREFUSED",
      "ECONNABORTED",
      "EPIPE",
      "EHOSTUNREACH",
      "ENETUNREACH",
      "ERR_STREAM_PREMATURE_CLOSE",
    ].includes(code ?? "") ||
    [421, 425, 426, 450, 451].includes(Number(code)) ||
    /not connected|no response|channel closed|connection (lost|closed|replaced)|socket closed|server sent FIN packet unexpectedly|timed? ?out/i.test(
      (err as Error).message ?? "",
    )
  );
}

/** No progress for the stall timeout. Never retried: a dead channel would only stall again. */
class TransferStallError extends Error {
  readonly code = "ETIMEDOUT";

  constructor(seconds: number) {
    super(`Transfer stalled: no progress for ${seconds}s`);
    this.name = "TransferStallError";
  }
}

/** A live copy did not finish within its time limit. */
export class CopyTimeoutError extends Error {
  readonly code = "ETIMEDOUT";

  constructor() {
    super("The copy timed out");
    this.name = "CopyTimeoutError";
  }
}

/** The copy noticed between two steps that it had been stopped. */
export class CopyStoppedError extends Error {
  /** With `commitIssued`, the final rename was already sent, so the destination may have been replaced. */
  constructor(readonly commitIssued: boolean) {
    super("This operation was aborted");
    this.name = "CopyStoppedError";
  }
}

/** Throw a subclass from `check` when the file must not be copied. Never retried. */
export class CopyRefusedError extends Error {}

export interface CopySide {
  endpoint: TransferEndpoint;
  ref: EndpointRef;
}

/** One known version of a file. The copy fails if the source stops matching it. */
export interface FixedSource {
  kind: "fixed";
  path: string;
  size: number;
  mtimeMs: number;
  mode: number;
}

/**
 * A file that may be saved again while it is read. Whatever is read is copied
 * in one stream, stamped with the current time, and reported as `content`. A
 * live copy is never resumed: any failure removes its staging file.
 */
export interface LiveSource {
  kind: "live";
  path: string;
  mode: number;
  /** Size to announce to the destination, read right before the file is opened. */
  size(): Promise<number>;
}

export interface FileCopyHooks {
  /**
   * Record ownership of the staging file. Called once, synchronously between
   * the abort check and the request that creates the file. A throw stops the copy.
   */
  beforeStaging?(stagingPath: string): void;
  /**
   * Record the intent to replace the final file. Runs right after the last
   * abort check, and the rename follows at once; if this returns a promise, it
   * is awaited and the abort check repeated. A throw stops the copy.
   */
  beforeCommit?(expectedDigest: string | null): void | Promise<void>;
  /** The final file is in place. Called synchronously after the rename. Must not throw. */
  committed?(): void;
  /**
   * Check that the file may still be copied, at the start of each attempt and
   * just before the commit. The reading returned at the start is what the
   * source is compared with from then on; null keeps the current one.
   */
  check?(phase: "start" | "commit"): Promise<{ mode: number; mtimeMs: number } | null>;
  /** Bytes were copied; some may be given back later. */
  copied?(bytes: number): void;
  /** Bytes reported by `copied` have to be copied again, or never will be. */
  returned?(bytes: number, reason: "attemptEnded" | "stagingLost"): void;
  /** Checksum progress over both sides; first called with 0 checked bytes. */
  verifying?(checkedBytes: number, totalBytes: number): void;
  /**
   * An attempt ended early. Return "stop" to give up, "resume" to continue
   * later whatever the error was, or nothing to let the error decide.
   */
  interrupted?(): "stop" | "resume" | undefined;
}

export interface FileCopyOptions {
  /** Names the file in error messages. */
  label: string;
  from: CopySide;
  to: CopySide;
  source: FixedSource | LiveSource;
  finalPath: string;
  /** Fixed source: fail after this long without progress. Live source: the limit for the whole copy. */
  timeoutMs: () => number;
  /** Attempts allowed after a dead channel. */
  maxRetries?: () => number;
  /** Compare SHA-256 checksums of both sides before the commit. */
  verify?: boolean;
  /** Shared speed limit; a copy without one is never slowed down. */
  limiter?: TransferRateLimiter;
  /** Let a small file use a multiplexed channel. */
  sharedChannel?: boolean;
  /** Parallel ranges this copy may use now, itself included. */
  rangeSlots?: () => number;
  hooks?: FileCopyHooks;
}

export type CopyOutcome =
  /** The final file is in place. `content` describes the bytes read from a live source. */
  | { status: "copied"; content: { size: number; hash: string } | null }
  /** Stopped early. Call `run` again to continue from the checkpoint. */
  | { status: "resume" }
  /** With `commitIssued`, the rename was already sent, so the destination may have been replaced. */
  | { status: "failed"; error: Error; commitIssued: boolean };

interface Timeout {
  ms(): number;
  error(ms: number): Error;
  /** One limit for the whole attempt instead of one that restarts on progress. */
  total: boolean;
}

interface OpenStream {
  on(event: "error", listener: (err: Error) => void): unknown;
  destroy(): unknown;
}

/** One run of a copy: its abort, its timer, and the streams to tear down. */
class Attempt {
  /** Destination-confirmed offset of the streams in flight, when known. */
  confirmed: (() => number | undefined) | null = null;
  commitIssued = false;
  private controller = new AbortController();
  private streams: OpenStream[] = [];
  private reject!: (err: Error) => void;
  private stopped: Promise<never>;
  private timer: NodeJS.Timeout | undefined;
  private onStop = (): void => this.stop(this.stopSignal.reason as Error);

  constructor(
    private stopSignal: AbortSignal,
    private timeout: Timeout,
  ) {
    this.stopped = new Promise<never>((_, reject) => {
      this.reject = reject;
    });
    void this.stopped.catch(() => {});
    stopSignal.addEventListener("abort", this.onStop, { once: true });
    if (stopSignal.aborted) this.onStop();
    this.progress();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Give up waiting for work on a dead channel, which may never settle, once the attempt stops. */
  race<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      work.then(resolve, reject);
      this.stopped.catch(reject);
    });
  }

  check(): void {
    if (this.signal.aborted) throw new CopyStoppedError(this.commitIssued);
  }

  /** Restart the stall timer. */
  progress(): void {
    if (this.signal.aborted || (this.timeout.total && this.timer)) return;
    clearTimeout(this.timer);
    const ms = this.timeout.ms();
    this.timer = setTimeout(() => this.stop(this.timeout.error(ms)), ms);
  }

  /** Stop the stall timer while the copy waits for something other than its channel. */
  hold(): void {
    if (!this.timeout.total) clearTimeout(this.timer);
  }

  /** Wait for a stream to open. One that opens after the attempt stopped is destroyed. */
  open<T extends OpenStream>(opening: Promise<T>): Promise<T> {
    return this.race(
      opening.then((stream) => {
        stream.on("error", () => {});
        if (this.signal.aborted) stream.destroy();
        else this.streams.push(stream);
        return stream;
      }),
    );
  }

  /** All streams finished; a later stop must not touch them. */
  streamsDone(): void {
    this.streams.length = 0;
    this.confirmed = null;
  }

  stop(err: Error): void {
    this.reject(err);
    this.controller.abort();
    for (const stream of this.streams) stream.destroy();
  }

  close(): void {
    clearTimeout(this.timer);
    this.stopSignal.removeEventListener("abort", this.onStop);
  }
}

/** Pass chunks through after `onChunk` has seen them; a throw fails the stream. */
function tap(onChunk: (chunk: Buffer) => void): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        onChunk(chunk);
      } catch (err) {
        callback(err as Error);
        return;
      }
      callback(null, chunk);
    },
  });
}

function waitForLocalOpen(stream: TransferWriteStream): Promise<void> {
  if (!("fd" in stream) || (stream as unknown as { fd: number | null }).fd !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onOpen = (): void => {
      stream.removeListener("error", onError);
      resolve();
    };
    const onError = (err: Error): void => {
      stream.removeListener("open", onOpen);
      reject(err);
    };
    stream.once("open", onOpen);
    stream.once("error", onError);
  });
}

/**
 * Copies one file to a staging file beside its destination, then renames it
 * into place. Picks a server-side copy, parallel ranges, or a single stream.
 *
 * One instance lasts for the whole life of a copy: it keeps the staging path,
 * the checkpoint and the retry count between calls to `run`. The staging file
 * of a fixed source is left in place when a run fails, and its owner removes
 * it with `removeStaging`.
 */
export class FileCopy {
  readonly stagingPath: string;
  private checkpointBytes = 0;
  /** Bytes reported as copied but not covered by the checkpoint. */
  private unconfirmed = 0;
  private recorded = false;
  private retries = 0;
  /** The source version every check compares with. */
  private mtimeMs: number;
  private mode: number;
  private versionCaptured = false;
  private versionToken: string | undefined;
  private readonly hooks: FileCopyHooks;

  constructor(private readonly options: FileCopyOptions) {
    this.stagingPath = stagingPathFor(options.finalPath);
    this.hooks = options.hooks ?? {};
    this.mode = options.source.mode;
    this.mtimeMs = options.source.kind === "fixed" ? options.source.mtimeMs : 0;
  }

  /** Bytes the next run can skip. */
  get checkpoint(): number {
    return this.checkpointBytes;
  }

  /** True once `beforeStaging` succeeded, so a staging file may exist. */
  get stagingRecorded(): boolean {
    return this.recorded;
  }

  /** Make one attempt. Never rejects. Aborting `stop` interrupts it; only one run at a time. */
  async run(stop: AbortSignal): Promise<CopyOutcome> {
    const { source, timeoutMs } = this.options;
    const attempt = new Attempt(
      stop,
      source.kind === "live"
        ? { ms: timeoutMs, error: () => new CopyTimeoutError(), total: true }
        : {
            ms: timeoutMs,
            error: (ms) => new TransferStallError(Math.max(1, Math.round(ms / 1000))),
            total: false,
          },
    );
    try {
      if (source.kind === "live") {
        const content = await this.stageLive(attempt, source);
        await this.commit(attempt, null);
        return { status: "copied", content };
      }
      const expectedDigest = await this.stageFixed(attempt, source);
      await this.commit(attempt, expectedDigest);
      return { status: "copied", content: null };
    } catch (err) {
      return await this.settle(attempt, err as Error, stop);
    } finally {
      attempt.close();
    }
  }

  /** Give the checkpoint back: the next run starts from byte zero. */
  discard(): void {
    this.giveBack("attemptEnded");
  }

  async removeStaging(): Promise<void> {
    await this.options.to.endpoint.removeFile(this.stagingPath);
  }

  private async stageLive(attempt: Attempt, source: LiveSource): Promise<{ size: number; hash: string }> {
    const to = this.options.to.endpoint;
    const announced = await attempt.race(source.size());
    const hash = createHash("sha256");
    let size = 0;
    await this.stream(attempt, {}, this.mode, { size: announced }, (chunk) => {
      hash.update(chunk);
      size += chunk.length;
    });
    attempt.check();
    // Not raced: the staging file is removed on failure, and a late metadata
    // write must not reach the server after that.
    await to.setMeta(this.stagingPath, { mtimeMs: Date.now(), mode: this.mode });
    attempt.check();
    return { size, hash: hash.digest("hex") };
  }

  /** Fill and check the staging file; returns the verified digest, or null without verification. */
  private async stageFixed(attempt: Attempt, source: FixedSource): Promise<string | null> {
    const { from, to, verify = false } = this.options;
    const { size } = source;
    const checkpointed = this.checkpointed;
    if (this.hooks.check) {
      const reading = await attempt.race(this.hooks.check("start"));
      if (reading) {
        this.mode = reading.mode;
        if (!from.endpoint.fileVersion) this.mtimeMs = reading.mtimeMs;
      }
    }
    await attempt.race(this.checkSource(source));
    if (this.checkpointBytes > 0) {
      const part = await attempt.race(to.endpoint.statOrNull(this.stagingPath));
      if (!part || part.isDir || part.isSymlink || part.size < this.checkpointBytes || part.size > size) {
        this.giveBack("stagingLost");
      }
    }
    attempt.check();
    attempt.progress();

    let confirmedSize: number | undefined;
    let needsMeta = !to.endpoint.writesMeta || verify;
    if (checkpointed && this.checkpointBytes === size) confirmedSize = size;
    else if (!(await this.fastCopy(attempt, source))) {
      const rangeCount = this.rangeCount(size);
      if (rangeCount > 1) {
        needsMeta = true;
        confirmedSize = await this.copyRanges(attempt, source, rangeCount);
      } else confirmedSize = await this.copyStream(attempt, source);
    }

    await attempt.race(this.checkSource(source));
    if (confirmedSize !== size && (await attempt.race(this.stagedSize())) !== size) {
      throw new Error(`Size mismatch in staged file: ${this.options.label}`);
    }
    attempt.check();
    const digest = verify ? await this.verify(attempt, source) : null;
    attempt.check();
    if (needsMeta) {
      await attempt.race(to.endpoint.setMeta(this.stagingPath, { mtimeMs: this.mtimeMs, mode: this.mode }));
      attempt.check();
    }
    return digest;
  }

  private async commit(attempt: Attempt, expectedDigest: string | null): Promise<void> {
    const { to, finalPath, source } = this.options;
    if (this.hooks.check) {
      await attempt.race(this.hooks.check("commit"));
      attempt.check();
    }
    const recording = this.hooks.beforeCommit?.(expectedDigest);
    if (recording instanceof Promise) {
      await recording;
      attempt.check();
    }
    attempt.commitIssued = true;
    if (source.kind === "live") {
      await to.endpoint.renameReplacing(this.stagingPath, finalPath, { signal: attempt.signal });
      attempt.check();
    } else {
      // A rename that was sent is always waited for: its result decides whether the file is done.
      await to.endpoint.renameReplacing(this.stagingPath, finalPath);
    }
    this.checkpointBytes = 0;
    this.unconfirmed = 0;
    this.hooks.committed?.();
  }

  /** Tear the attempt down, settle its progress, and decide whether the copy can continue. */
  private async settle(attempt: Attempt, error: Error, stop: AbortSignal): Promise<CopyOutcome> {
    attempt.close();
    attempt.stop(error);
    const failed: CopyOutcome = { status: "failed", error, commitIssued: attempt.commitIssued };
    if (this.options.source.kind === "live") {
      await this.removeStaging().catch(() => {});
      return failed;
    }
    if (this.checkpointed) this.confirm(attempt.confirmed?.() ?? this.checkpointBytes);
    this.rollback();
    if (await this.canResume(attempt, error, stop)) return { status: "resume" };
    this.discard();
    return failed;
  }

  private async canResume(attempt: Attempt, error: Error, stop: AbortSignal): Promise<boolean> {
    if (attempt.commitIssued || error instanceof TransferIntegrityError || error instanceof CopyRefusedError) return false;
    const decision = this.hooks.interrupted?.();
    if (decision) return decision === "resume";
    if (stop.aborted) return true;
    if (error instanceof TransferStallError || !isChannelError(error)) return false;
    this.retries++;
    if (this.retries > (this.options.maxRetries?.() ?? 0)) return false;
    const delayMs = Math.min(250 * 2 ** (this.retries - 1), 4000);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return true;
  }

  /**
   * Record ownership of the staging file. The only place that does: callers
   * create the file synchronously after this returns, so a stop cannot slip
   * between the abort check, the record and the create request.
   */
  private claimStaging(attempt: Attempt): void {
    attempt.check();
    if (this.recorded) return;
    this.hooks.beforeStaging?.(this.stagingPath);
    this.recorded = true;
  }

  private async checkSource(source: FixedSource): Promise<void> {
    const from = this.options.from.endpoint;
    const current = from.fileVersion ? await from.fileVersion(source.path) : await from.statOrNull(source.path);
    // FTP LIST can omit timestamps or round to the minute. Capture MDTM
    // immediately before reading, then compare the same clock after copying.
    if (from.fileVersion && current && !this.versionCaptured) {
      this.mtimeMs = current.mtimeMs;
      this.versionCaptured = true;
      if (current.etag) this.versionToken = current.etag;
    }
    const tokenChanged =
      this.versionToken !== undefined && current !== null && current.etag !== undefined && current.etag !== this.versionToken;
    if (
      !current ||
      ("isDir" in current && (current.isDir || ("isSymlink" in current && current.isSymlink))) ||
      current.size !== source.size ||
      current.mtimeMs !== this.mtimeMs ||
      tokenChanged
    ) {
      throw new Error(`Source changed during transfer: ${this.options.label}. Retry to copy the new version.`);
    }
  }

  private async stagedSize(): Promise<number | undefined> {
    const to = this.options.to.endpoint;
    return to.fileSize ? await to.fileSize(this.stagingPath) : (await to.statOrNull(this.stagingPath))?.size;
  }

  /** True when progress survives an interruption: both sides take ranges and the file is large. */
  private get checkpointed(): boolean {
    const { from, to, source } = this.options;
    return (
      source.kind === "fixed" &&
      !!from.endpoint.supportsRanges &&
      !!to.endpoint.supportsRanges &&
      source.size >= CHUNK_THRESHOLD
    );
  }

  private get unlimited(): boolean {
    return !this.options.limiter || this.options.limiter.rate === null;
  }

  private get sameEndpoint(): boolean {
    const from = this.options.from.ref;
    const to = this.options.to.ref;
    if (from.kind === "local" || to.kind === "local") return from.kind === to.kind;
    return from.sessionId === to.sessionId;
  }

  /** Mode and metadata for a new staging file; one to be verified stays private until then. */
  private stagingMode(): number {
    return this.options.verify ? 0o600 : this.mode;
  }

  private stagingMeta(): { meta?: { mtimeMs: number; mode: number } } {
    if (!this.options.to.endpoint.writesMeta || this.options.verify) return {};
    return { meta: { mtimeMs: this.mtimeMs, mode: this.mode } };
  }

  private rangeCount(size: number): number {
    const from = this.options.from.endpoint;
    const to = this.options.to.endpoint;
    const remaining = size - this.checkpointBytes;
    const slots = this.options.rangeSlots?.() ?? 1;
    const parallel =
      (from.supportsMultiplexing === true || to.supportsMultiplexing === true) &&
      this.checkpointed &&
      remaining >= MIN_PARALLEL_RANGE_BYTES * 2 &&
      this.unlimited &&
      slots > 1;
    return parallel ? Math.min(slots, Math.floor(remaining / MIN_PARALLEL_RANGE_BYTES)) : 1;
  }

  /** Copy on the server, or with a local clone. False when that isn't possible here. */
  private async fastCopy(attempt: Attempt, source: FixedSource): Promise<boolean> {
    const to = this.options.to.endpoint;
    if (!this.sameEndpoint || this.checkpointBytes > 0 || !to.copyFile || !this.unlimited) return false;
    this.claimStaging(attempt);
    const copied = await attempt.race(
      to.copyFile(source.path, this.stagingPath, {
        size: source.size,
        mode: this.stagingMode(),
        ...this.stagingMeta(),
        signal: attempt.signal,
      }),
    );
    if (!copied) {
      attempt.progress();
      return false;
    }
    this.dataDone(attempt);
    this.credit(source.size);
    if (this.checkpointed) this.confirm(source.size);
    return true;
  }

  /** Returns the size the destination confirmed, when it can. */
  private async copyStream(attempt: Attempt, source: FixedSource): Promise<number | undefined> {
    const { size } = source;
    const offset = this.checkpointBytes;
    const shared = this.options.sharedChannel === true && size <= SMALL_FILE_THRESHOLD;
    let bytes = 0;
    const dst = await this.stream(
      attempt,
      { ...(size > 0 ? { start: offset, end: size - 1 } : {}), paced: true, shared },
      this.stagingMode(),
      { start: offset, size: size - offset, shared, ...this.stagingMeta() },
      (chunk, sink) => {
        attempt.progress();
        if (bytes + chunk.length > size - offset) throw new Error(`Source grew during transfer: ${this.options.label}`);
        bytes += chunk.length;
        this.credit(chunk.length);
        if (this.checkpointed) this.confirm(sink.confirmedBytes?.() ?? offset);
      },
    );
    this.dataDone(attempt);
    if (bytes !== size - offset) throw new Error(`Source ended early: ${this.options.label}`);
    if (this.checkpointed) this.confirm(size);
    attempt.streamsDone();
    return dst.confirmedBytes?.();
  }

  /** Open both sides, claiming the staging file in between, and copy one stream. */
  private async stream(
    attempt: Attempt,
    read: { start?: number; end?: number; paced?: boolean; shared?: boolean },
    mode: number,
    write: { start?: number; size: number; shared?: boolean; meta?: { mtimeMs: number; mode: number } },
    onChunk: (chunk: Buffer, dst: TransferWriteStream) => void,
  ): Promise<TransferWriteStream> {
    const { from, to, source } = this.options;
    const { signal } = attempt;
    const src = await attempt.open(from.endpoint.createReadStream(source.path, { ...read, signal }));
    this.claimStaging(attempt);
    const dst = await attempt.open(to.endpoint.createWriteStream(this.stagingPath, mode, { ...write, signal }));
    attempt.confirmed = () => dst.confirmedBytes?.();
    const counter = tap((chunk) => onChunk(chunk, dst));
    await attempt.race(this.pipe(attempt, src, counter, dst));
    return dst;
  }

  /** Returns the size the destination confirmed, when it can. */
  private async copyRanges(attempt: Attempt, source: FixedSource, rangeCount: number): Promise<number | undefined> {
    const { from, to, label } = this.options;
    const { size } = source;
    const { signal } = attempt;
    const offset = this.checkpointBytes;
    const remaining = size - offset;
    const ranges: { start: number; end: number }[] = [];
    const baseSize = Math.floor(remaining / rangeCount);
    let cursor = offset;
    for (let i = 0; i < rangeCount; i++) {
      const end = i === rangeCount - 1 ? size - 1 : cursor + baseSize - 1;
      ranges.push({ start: cursor, end });
      cursor = end + 1;
    }
    const openWrite = (range: { start: number; end: number }): Promise<TransferWriteStream> =>
      attempt.open(
        to.endpoint.createWriteStream(this.stagingPath, this.stagingMode(), {
          start: range.start,
          size: range.end - range.start + 1,
          signal,
        }),
      );

    // Open range 0's destination stream first so the staging file exists
    // before sibling ranges open it with "r+" at non-zero offsets.
    this.claimStaging(attempt);
    const firstDst = await openWrite(ranges[0]);
    if (ranges[0].start === 0) await attempt.race(waitForLocalOpen(firstDst));

    const rangeConfirmed = ranges.map((r) => r.start);
    const rangeDsts: (TransferWriteStream | null)[] = ranges.map((_, i) => (i === 0 ? firstDst : null));
    const contiguousConfirmed = (): number => {
      let pos = offset;
      for (let i = 0; i < rangeCount; i++) {
        const confirmed = Math.max(rangeConfirmed[i], rangeDsts[i]?.confirmedBytes?.() ?? rangeConfirmed[i]);
        const rangeEnd = ranges[i].end + 1;
        if (confirmed < rangeEnd) return Math.min(confirmed, rangeEnd);
        pos = rangeEnd;
      }
      return pos;
    };
    attempt.confirmed = contiguousConfirmed;

    let totalBytes = 0;
    await attempt.race(
      Promise.all(
        ranges.map(async (range, index) => {
          const expectedLen = range.end - range.start + 1;
          const [src, dst] = await Promise.all([
            attempt.open(
              from.endpoint.createReadStream(source.path, { start: range.start, end: range.end, signal, paced: true }),
            ),
            index === 0 ? firstDst : openWrite(range),
          ]);
          rangeDsts[index] = dst;
          let rangeBytes = 0;
          const counter = tap((chunk) => {
            attempt.progress();
            if (rangeBytes + chunk.length > expectedLen) throw new Error(`Source grew during transfer: ${label}`);
            rangeBytes += chunk.length;
            totalBytes += chunk.length;
            this.credit(chunk.length);
            rangeConfirmed[index] = Math.max(rangeConfirmed[index], dst.confirmedBytes?.() ?? range.start);
            this.confirm(contiguousConfirmed());
          });
          await this.pipe(attempt, src, counter, dst);
          if (rangeBytes !== expectedLen) throw new Error(`Source ended early: ${label}`);
          rangeConfirmed[index] = range.end + 1;
          this.confirm(contiguousConfirmed());
        }),
      ),
    );
    this.dataDone(attempt);
    if (totalBytes !== remaining) throw new Error(`Source ended early: ${label}`);
    this.confirm(size);
    attempt.streamsDone();
    return rangeDsts.every((dst, i) => dst?.confirmedBytes?.() === ranges[i].end + 1) ? size : undefined;
  }

  /** The data is written: only a checksum pass can still stall on its own reads. */
  private dataDone(attempt: Attempt): void {
    if (this.options.verify) attempt.progress();
    else attempt.hold();
    attempt.check();
  }

  private pipe(attempt: Attempt, src: Readable, counter: Transform, dst: TransferWriteStream): Promise<void> {
    // A byte copied between two servers crosses the Mac twice (download then
    // upload), so it consumes two units of the one shared budget.
    const remoteSides = [this.options.from.ref, this.options.to.ref].filter((ref) => ref.kind === "sftp").length;
    const throttle = remoteSides > 0 ? this.throttle(attempt, remoteSides === 2 ? 2 : 1) : null;
    return throttle ? pipeline(src, throttle, counter, dst) : pipeline(src, counter, dst);
  }

  private throttle(attempt: Attempt, weight: 1 | 2): Transform | null {
    const { limiter } = this.options;
    if (!limiter) return null;
    return createThrottle({
      limiter,
      weight,
      signal: attempt.signal,
      onWait: () => attempt.hold(),
      onResume: () => attempt.progress(),
    });
  }

  /** Read both sides back and compare them. */
  private async verify(attempt: Attempt, source: FixedSource): Promise<string> {
    const { from, to, label } = this.options;
    const { size } = source;
    let checkedBytes = 0;
    this.hooks.verifying?.(0, size * 2);
    const digest = (side: CopySide, path: string): Promise<string> =>
      attempt.race(
        digestEndpoint(
          side.endpoint,
          path,
          size,
          attempt.signal,
          (bytes) => {
            checkedBytes += bytes;
            attempt.progress();
            this.hooks.verifying?.(checkedBytes, size * 2);
          },
          side.ref.kind === "sftp" && this.options.limiter ? () => this.throttle(attempt, 1)! : undefined,
        ),
      );
    const sourceDigest = await digest(from, source.path);
    await attempt.race(this.checkSource(source));
    const stagedDigest = await digest(to, this.stagingPath);
    if (sourceDigest !== stagedDigest) {
      throw new TransferIntegrityError(`SHA-256 mismatch: ${label}. Retry to copy fresh content.`);
    }
    await attempt.race(this.checkSource(source));
    return sourceDigest;
  }

  private credit(bytes: number): void {
    this.unconfirmed += bytes;
    this.hooks.copied?.(bytes);
  }

  /** Move the checkpoint up to an offset the destination confirmed. */
  private confirm(offset: number): void {
    if (offset <= this.checkpointBytes) return;
    this.unconfirmed = Math.max(0, this.unconfirmed - (offset - this.checkpointBytes));
    this.checkpointBytes = offset;
  }

  /** Give back what the checkpoint does not cover. */
  private rollback(): void {
    const bytes = this.unconfirmed;
    this.unconfirmed = 0;
    if (bytes > 0) this.hooks.returned?.(bytes, "attemptEnded");
  }

  private giveBack(reason: "attemptEnded" | "stagingLost"): void {
    const bytes = this.unconfirmed + this.checkpointBytes;
    this.unconfirmed = 0;
    this.checkpointBytes = 0;
    if (bytes > 0) this.hooks.returned?.(bytes, reason);
  }
}
