/**
 * Pipelined SFTP stream adapters.
 *
 * ssh2's own ReadStream/WriteStream keep a single request in flight, so a
 * stream's throughput is capped at one chunk per round trip (256 KiB ÷ RTT,
 * e.g. ~3 MiB/s on a 20 ms link no matter how much bandwidth is available).
 * OpenSSH's sftp client and rclone keep dozens of reads/writes outstanding;
 * these adapters do the same on one leased channel while preserving Node
 * stream backpressure, abort handling, and the destination-confirmed byte
 * accounting the transfer queue uses to resume after a failure.
 */
import { Readable, Writable } from "stream";
import type { SFTPWrapper } from "ssh2";

const WINDOW = 32;
const CHUNK = 128 * 1024;
/** Smallest read while paced, so a low limit does not land one 128 KiB lump. */
const MIN_PACED_READ = 16 * 1024;
/** About two and a half limiter grants: its slices are 0.02 s of budget. */
const PACED_READ_SECONDS = 0.05;
/**
 * Read-ahead, shared across active paced streams. Reads in flight *and* bytes
 * already buffered count against it, so the small per-stream buffer cannot add
 * a second, hidden lead. It is a lower bound: the pump may overshoot by one
 * read per stream, which keeps a read in flight instead of idling a round trip.
 * 0.1 s keeps the largest 1 s wire sample near 2.0 MB at 2 MB/s. A 0.2 s lead
 * still missed 1.9 MB/s at 150 ms RTT and pushed a 1 s sample to 2.25 MB.
 */
const PACED_LEAD_SECONDS = 0.1;

/**
 * Read size while a limit is on: 0.05 s of this stream's share of the budget,
 * bounded by 16 KiB and one chunk. A 0.1 MB/s limit still reads 16 KiB at a
 * time instead of 128 KiB, and a four-way 2 MB/s split reads 25 KiB per stream.
 */
export function pipelinedReadLength(bytesPerSecond: number | null, activePacedStreams = 1): number {
  if (bytesPerSecond === null) return CHUNK;
  const share = bytesPerSecond / Math.max(1, activePacedStreams);
  return Math.min(CHUNK, Math.max(MIN_PACED_READ, Math.round(share * PACED_READ_SECONDS)));
}

/** Per-stream share of the read-ahead budget, in bytes. */
export function pipelinedLeadBytes(bytesPerSecond: number | null, activePacedStreams = 1): number {
  if (bytesPerSecond === null) return Infinity;
  const share = bytesPerSecond / Math.max(1, activePacedStreams);
  return share * PACED_LEAD_SECONDS;
}

/**
 * Cap on concurrent reads for one paced stream. The byte budget in the stream
 * does the real work; this keeps a very high rate from opening dozens of reads.
 */
export function pipelinedReadWindow(bytesPerSecond: number | null, activePacedStreams = 1): number {
  if (bytesPerSecond === null) return WINDOW;
  const length = pipelinedReadLength(bytesPerSecond, activePacedStreams);
  return Math.min(WINDOW, Math.max(1, Math.ceil(pipelinedLeadBytes(bytesPerSecond, activePacedStreams) / length)));
}

export interface PipelinedReadOptions {
  start?: number;
  /** Inclusive end offset, matching ssh2's createReadStream. */
  end?: number;
  /** Re-read on each pump so turning the limit off restores the full window. */
  window?: () => number;
  /** Read size, re-read each pump so a low limit uses smaller reads. */
  readLength?: () => number;
  /**
   * Per-stream budget for reads in flight plus already-buffered bytes. Re-read
   * each pump so a rate change applies immediately. Absent means unbounded.
   */
  leadBytes?: () => number;
}

export interface PipelinedWriteOptions {
  start?: number;
  /** Metadata applied with FSETSTAT to the open handle during CLOSE. */
  meta?: { mtimeMs: number; mode?: number };
}

/** Readable that issues up to WINDOW concurrent sftp.read requests. */
export interface PipelinedReadStream extends Readable {
  /** True once every byte was delivered and the handle was closed cleanly. */
  completed: boolean;
}

/** Writable that issues up to WINDOW concurrent sftp.write requests. */
export interface PipelinedWriteStream extends Writable {
  /** Highest contiguous byte offset the server has acknowledged so far. */
  confirmedBytes(): number;
  /** True once the server acknowledged the final CLOSE. */
  committed: boolean;
}

export function createPipelinedReadStream(
  sftp: SFTPWrapper,
  path: string,
  options: PipelinedReadOptions = {},
): Promise<PipelinedReadStream> {
  return new Promise((resolve, reject) => {
    sftp.open(path, "r", 0o600, (err, handle) => {
      if (err) reject(err);
      else resolve(new ReadStream(sftp, handle, options));
    });
  });
}

export function createPipelinedWriteStream(
  sftp: SFTPWrapper,
  path: string,
  mode: number | undefined,
  options: PipelinedWriteOptions = {},
): Promise<PipelinedWriteStream> {
  return new Promise((resolve, reject) => {
    const start = options.start ?? 0;
    sftp.open(path, start > 0 ? "r+" : "w", mode ?? 0o600, (err, handle) => {
      if (err) reject(err);
      else resolve(new WriteStream(sftp, handle, start, options.meta));
    });
  });
}

interface Range {
  start: number;
  end: number;
}

class ReadStream extends Readable {
  completed = false;
  private handle: Buffer | null;
  private ranges: Range[] = [];
  private ready = new Map<number, Buffer>();
  private outstanding = 0;
  private nextPush: number;
  private needPush = false;
  private sawEof = false;
  private window: () => number;
  private readLength: () => number;
  private leadBytes: (() => number) | null;

  constructor(
    private sftp: SFTPWrapper,
    handle: Buffer,
    options: PipelinedReadOptions,
  ) {
    const readLength = options.readLength ?? (() => CHUNK);
    // A paced stream buffers at most 16 KiB. Buffering one whole read (25-100
    // KB) made push() and the byte budget stall each other, starving
    // concurrent downloads to a fraction of the limit.
    const highWaterMark = options.leadBytes ? MIN_PACED_READ : CHUNK;
    super({ highWaterMark });
    this.handle = handle;
    this.nextPush = options.start ?? 0;
    this.window = options.window ?? (() => WINDOW);
    this.readLength = readLength;
    this.leadBytes = options.leadBytes ?? null;
    this.ranges.push({ start: this.nextPush, end: options.end !== undefined ? options.end + 1 : Infinity });
  }

  _read(): void {
    this.needPush = false;
    this.drain();
    this.pump();
  }

  /** Bytes already read from the server but not yet handed to the consumer. */
  private bufferedBytes(): number {
    let total = this.readableLength;
    for (const chunk of this.ready.values()) total += chunk.length;
    return total;
  }

  private pump(): void {
    if (this.destroyed || this.needPush) return;
    const window = this.window();
    const lead = this.leadBytes ? this.leadBytes() : Infinity;
    while (this.outstanding < window && this.ranges.length > 0) {
      const length = Math.min(this.readLength(), this.ranges[0].end - this.ranges[0].start);
      if (length <= 0) {
        this.ranges.shift();
        continue;
      }
      // Reading is what puts bytes on the wire before the throttle paces them,
      // so the lead counts reads in flight *and* what is already buffered. Keep
      // one read allowed even when the share is smaller than one read; a full
      // buffer otherwise waits for a _read that never comes.
      const inFlight = this.outstanding * length + this.bufferedBytes();
      if (this.outstanding > 0 && inFlight >= lead) break;
      const range = this.ranges.shift()!;
      const offset = range.start;
      if (range.end > offset + length) this.ranges.unshift({ start: offset + length, end: range.end });
      this.outstanding++;
      const buffer = Buffer.allocUnsafe(length);
      this.sftp.read(this.handle!, buffer, 0, length, offset, (err, bytesRead, data) => {
        this.outstanding--;
        if (this.destroyed) return;
        if (err) {
          this.destroy(err);
          return;
        }
        const chunk = data ?? buffer.subarray(0, bytesRead);
        if (bytesRead <= 0) {
          this.sawEof = true;
          this.ranges.length = 0;
        } else {
          this.ready.set(offset, chunk);
          if (bytesRead < length) this.ranges.unshift({ start: offset + bytesRead, end: offset + length });
        }
        this.drain();
        this.pump();
      });
    }
  }

  private drain(): void {
    for (;;) {
      const chunk = this.ready.get(this.nextPush);
      if (!chunk) break;
      this.ready.delete(this.nextPush);
      this.nextPush += chunk.length;
      if (!this.push(chunk)) {
        this.needPush = true;
        return;
      }
    }
    if (this.outstanding === 0 && this.ready.size === 0 && (this.sawEof || this.nextPush >= this.knownEnd())) {
      this.completed = true;
      this.push(null);
    }
  }

  private knownEnd(): number {
    const first = this.ranges[0];
    return first ? first.end : this.nextPush;
  }

  _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    const handle = this.handle;
    this.handle = null;
    if (!handle) {
      callback(err);
      return;
    }
    this.sftp.close(handle, (closeErr) => callback(closeErr && !err ? closeErr : err));
  }
}

class WriteStream extends Writable {
  committed = false;
  private handle: Buffer | null;
  private pos: number;
  private acked: number;
  private entries: { end: number; done: boolean }[] = [];
  private front = 0;
  private outstanding = 0;
  private deferred: ((error?: Error | null) => void) | null = null;
  private finalCallback: ((error?: Error | null) => void) | null = null;
  private failure: Error | null = null;

  constructor(
    private sftp: SFTPWrapper,
    handle: Buffer,
    start: number,
    private meta?: { mtimeMs: number; mode?: number },
  ) {
    super();
    this.handle = handle;
    this.pos = start;
    this.acked = start;
  }

  confirmedBytes(): number {
    return this.acked;
  }

  _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.failure) {
      callback(this.failure);
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const entry = { end: this.pos + buffer.length, done: false };
    const offset = this.pos;
    this.pos = entry.end;
    this.entries.push(entry);
    this.outstanding++;
    this.sftp.write(this.handle!, buffer, 0, buffer.length, offset, (err) => {
      this.outstanding--;
      if (this.destroyed) return;
      if (err) {
        this.failure = err as Error;
        // The scheduling callback may already have admitted the next write.
        // Fail the stream without calling that callback a second time.
        this.destroy(err as Error);
        return;
      }
      entry.done = true;
      this.advanceAcked();
      this.releaseSlot();
    });
    if (this.failure) callback(this.failure);
    else if (this.outstanding < WINDOW) callback();
    else this.deferred = callback;
  }

  private advanceAcked(): void {
    while (this.front < this.entries.length && this.entries[this.front].done) {
      this.acked = this.entries[this.front].end;
      this.front++;
    }
    if (this.front > 64) {
      this.entries.splice(0, this.front);
      this.front = 0;
    }
  }

  private releaseSlot(): void {
    if (this.deferred && this.outstanding < WINDOW) {
      const callback = this.deferred;
      this.deferred = null;
      callback();
    }
    if (this.finalCallback && this.outstanding === 0) this.finish();
  }

  _final(callback: (error?: Error | null) => void): void {
    if (this.failure) {
      callback(this.failure);
      return;
    }
    if (this.outstanding === 0) {
      this.finish(callback);
      return;
    }
    this.finalCallback = callback;
  }

  private finish(callback = this.finalCallback ?? undefined): void {
    this.finalCallback = null;
    const handle = this.handle;
    this.handle = null;
    if (!handle || !callback) {
      callback?.();
      return;
    }
    // FSETSTAT rides along with CLOSE on the same handle: the metadata write
    // and the close acknowledgement land after one round trip instead of a
    // separate setstat after close. One channel handles requests in order, so
    // the mode/mtime are applied before the handle is closed.
    const setMeta = this.meta
      ? new Promise<void>((resolve, reject) => {
          const t = Math.floor(this.meta!.mtimeMs / 1000);
          const mode = this.meta!.mode != null ? this.meta!.mode & 0o7777 : undefined;
          this.sftp.fsetstat(handle, { mode, atime: t, mtime: t }, (err) => (err ? reject(err) : resolve()));
        })
      : Promise.resolve();
    const close = new Promise<void>((resolve, reject) =>
      this.sftp.close(handle, (err) => {
        if (!err) this.committed = true;
        err ? reject(err) : resolve();
      }),
    );
    Promise.all([setMeta, close]).then(
      () => callback(),
      (err: Error) => callback(err),
    );
  }

  _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    const handle = this.handle;
    this.handle = null;
    if (handle) this.sftp.close(handle, () => {});
    callback(err);
  }
}
