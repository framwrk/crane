/**
 * Pipelined SMB2/3 stream adapters.
 *
 * smb3-client's built-in WriteStream/ReadStream serialize chunks to 64 KiB and
 * only ever request 1 credit per response, capping throughput to ~64 KiB / RTT
 * (~1.5 MiB/s on a 40 ms link). These adapters pipeline up to DEFAULT_WINDOW
 * concurrent READ/WRITE requests (up to 256 KiB each when LARGE_MTU is
 * negotiated), dynamically bounded by negotiated maxReadSize/maxWriteSize and
 * available SMB credits so credit starvation or deadlock is impossible even
 * against servers with tiny credit limits.
 */
import { Readable, Writable } from "stream";
import type { SmbFileHandle } from "smb3-client";
import type { TransferWriteStream } from "../transfer/transfer-endpoint";

export const SMB_CREDIT_UNIT = 65_536;
export const SMB_DEFAULT_WINDOW = 32;
export const SMB_DEFAULT_CHUNK = 256 * 1024;

const MIN_PACED_READ = 16 * 1024;
const PACED_READ_SECONDS = 0.05;
const PACED_LEAD_SECONDS = 0.1;
const MAX_TARGET_CREDITS = 512;

export function smbPipelinedReadLength(
  bytesPerSecond: number | null,
  activePacedStreams = 1,
  maxChunk = SMB_DEFAULT_CHUNK,
): number {
  if (bytesPerSecond === null) return maxChunk;
  const share = bytesPerSecond / Math.max(1, activePacedStreams);
  return Math.min(maxChunk, Math.max(MIN_PACED_READ, Math.round(share * PACED_READ_SECONDS)));
}

export function smbPipelinedLeadBytes(bytesPerSecond: number | null, activePacedStreams = 1): number {
  if (bytesPerSecond === null) return Infinity;
  const share = bytesPerSecond / Math.max(1, activePacedStreams);
  return share * PACED_LEAD_SECONDS;
}

export function smbPipelinedReadWindow(
  bytesPerSecond: number | null,
  activePacedStreams = 1,
  maxChunk = SMB_DEFAULT_CHUNK,
): number {
  if (bytesPerSecond === null) return SMB_DEFAULT_WINDOW;
  const length = smbPipelinedReadLength(bytesPerSecond, activePacedStreams, maxChunk);
  return Math.min(
    SMB_DEFAULT_WINDOW,
    Math.max(1, Math.ceil(smbPipelinedLeadBytes(bytesPerSecond, activePacedStreams) / length)),
  );
}

export function smbTargetCredits(window: number, chunkSize: number, supportsMultiCredit: boolean): number {
  const chargePerChunk = supportsMultiCredit ? Math.max(1, Math.ceil(chunkSize / SMB_CREDIT_UNIT)) : 1;
  return Math.min(MAX_TARGET_CREDITS, Math.max(1, window * chargePerChunk));
}

export interface SmbPipelinedReadOptions {
  start?: number;
  /** Inclusive end offset, matching Node.js fs.createReadStream. */
  end?: number;
  /** Maximum concurrent READ requests (or callback re-evaluated each pump). */
  window?: number | (() => number);
  /** Maximum bytes per READ request before credit/server caps. */
  chunkSize?: number;
  /** Dynamic per-read byte cap (used when transfer rate limiting is active). */
  readLength?: () => number;
  /** Per-stream byte budget for in-flight + buffered reads (paced mode). */
  leadBytes?: () => number;
  /** Maps raw smb3-client errors into Crane errno errors. */
  normalizeError?: (err: unknown) => Error;
}

export interface SmbPipelinedWriteOptions {
  start?: number;
  /** Maximum concurrent WRITE requests. */
  window?: number;
  /** Maximum bytes per WRITE request before credit/server caps. */
  chunkSize?: number;
  /** Maps raw smb3-client errors into Crane errno errors. */
  normalizeError?: (err: unknown) => Error;
}

export interface SmbPipelinedReadStream extends Readable {
  /** True once every byte was delivered cleanly. */
  completed: boolean;
}

export interface SmbPipelinedWriteStream extends TransferWriteStream {
  /** Highest contiguous byte offset acknowledged by the server. */
  confirmedBytes(): number;
  /** True once all writes and the final SMB CLOSE succeeded. */
  committed: boolean;
}

function defaultNormalizeError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function effectiveChunkSize(requested: number, negotiatedMax: number, supportsMultiCredit: boolean): number {
  const cap = supportsMultiCredit ? Math.max(1, negotiatedMax) : Math.min(SMB_CREDIT_UNIT, Math.max(1, negotiatedMax));
  return Math.max(1, Math.min(requested, cap));
}

interface Range {
  start: number;
  end: number;
}

class PipelinedSmbReadStream extends Readable implements SmbPipelinedReadStream {
  completed = false;
  private handle: SmbFileHandle | null;
  private readonly maxChunk: number;
  private readonly supportsMultiCredit: boolean;
  private readonly windowFn: () => number;
  private readonly readLengthFn: () => number;
  private readonly leadBytesFn: (() => number) | null;
  private readonly normalizeError: (err: unknown) => Error;
  private readonly ranges: Range[] = [];
  private readonly ready = new Map<number, Buffer>();
  private outstanding = 0;
  private inFlightBytes = 0;
  private nextPush: number;
  private needPush = false;
  private sawEof = false;
  private eofOffset = Infinity;
  private waitingForCredit = false;

  constructor(handle: SmbFileHandle, options: SmbPipelinedReadOptions = {}) {
    const maxChunk = effectiveChunkSize(options.chunkSize ?? SMB_DEFAULT_CHUNK, handle.maxReadSize, handle.supportsMultiCredit);
    const highWaterMark = options.leadBytes ? MIN_PACED_READ : maxChunk;
    super({ highWaterMark });
    this.handle = handle;
    this.maxChunk = maxChunk;
    this.supportsMultiCredit = handle.supportsMultiCredit;
    const fixedWindow = typeof options.window === "number" ? Math.max(1, options.window) : SMB_DEFAULT_WINDOW;
    this.windowFn = typeof options.window === "function" ? options.window : () => fixedWindow;
    this.readLengthFn = options.readLength ?? (() => maxChunk);
    this.leadBytesFn = options.leadBytes ?? null;
    this.normalizeError = options.normalizeError ?? defaultNormalizeError;

    const start = options.start ?? 0;
    this.nextPush = start;
    const fileEnd = Number.isFinite(handle.size) ? handle.size : Infinity;
    const exclusiveEnd = options.end !== undefined ? Math.min(options.end + 1, fileEnd) : fileEnd;
    if (exclusiveEnd > start) {
      this.ranges.push({ start, end: exclusiveEnd });
    }
  }

  _read(): void {
    this.needPush = false;
    this.drain();
    this.pump();
  }

  private bufferedBytes(): number {
    let total = this.readableLength;
    for (const chunk of this.ready.values()) total += chunk.length;
    return total;
  }

  private pump(): void {
    if (this.destroyed || this.needPush || !this.handle) return;
    const window = Math.max(1, this.windowFn());
    const lead = this.leadBytesFn ? this.leadBytesFn() : Infinity;

    while (!this.destroyed && !this.needPush && this.outstanding < window && this.ranges.length > 0) {
      const range = this.ranges[0];
      const rangeRemaining = range.end - range.start;
      if (rangeRemaining <= 0) {
        this.ranges.shift();
        continue;
      }
      const desiredLen = Math.min(Math.max(1, this.readLengthFn()), this.maxChunk, rangeRemaining);
      if (this.outstanding > 0 && this.inFlightBytes + this.bufferedBytes() >= lead) break;

      const desiredCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(desiredLen / SMB_CREDIT_UNIT)) : 1;
      const reserved = this.handle.tryTakeCredits(desiredCharge);
      if (reserved === 0) {
        // When requests are already in flight, their responses will replenish
        // credits and re-enter pump(). Only block waiting for 1+ credits when
        // nothing is in flight so we never deadlock even on 1-credit servers.
        if (this.outstanding === 0 && !this.waitingForCredit) {
          this.waitForCreditAndPump(desiredCharge);
        }
        break;
      }
      this.dispatchRead(reserved, window);
    }
  }

  private waitForCreditAndPump(desiredCharge: number): void {
    const handle = this.handle;
    if (!handle || this.destroyed) return;
    this.waitingForCredit = true;
    handle.reserveCredits(desiredCharge).then(
      (reserved) => {
        this.waitingForCredit = false;
        if (this.destroyed || !this.handle || this.needPush || this.ranges.length === 0) {
          handle.releaseCredits(reserved);
          if (!this.destroyed) this.drain();
          return;
        }
        this.dispatchRead(reserved, Math.max(1, this.windowFn()));
        this.pump();
      },
      (err) => {
        this.waitingForCredit = false;
        if (this.destroyed) return;
        this.destroy(this.normalizeError(err));
      },
    );
  }

  private dispatchRead(reserved: number, window: number): void {
    const handle = this.handle;
    if (!handle || this.destroyed || this.ranges.length === 0) {
      handle?.releaseCredits(reserved);
      return;
    }
    const range = this.ranges[0];
    const rangeRemaining = range.end - range.start;
    if (rangeRemaining <= 0) {
      this.ranges.shift();
      handle.releaseCredits(reserved);
      return;
    }

    const affordableBytes = this.supportsMultiCredit ? reserved * SMB_CREDIT_UNIT : SMB_CREDIT_UNIT;
    const length = Math.min(Math.max(1, this.readLengthFn()), this.maxChunk, rangeRemaining, affordableBytes);
    const actualCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(length / SMB_CREDIT_UNIT)) : 1;
    if (reserved > actualCharge) {
      handle.releaseCredits(reserved - actualCharge);
    }

    const offset = range.start;
    this.ranges.shift();
    if (range.end > offset + length) {
      this.ranges.unshift({ start: offset + length, end: range.end });
    }

    const targetCredits = smbTargetCredits(window, this.maxChunk, this.supportsMultiCredit);
    this.outstanding++;
    this.inFlightBytes += length;

    handle.readChunk(offset, length, actualCharge, targetCredits).then(
      (chunk) => {
        this.outstanding--;
        this.inFlightBytes = Math.max(0, this.inFlightBytes - length);
        if (this.destroyed) return;
        if (chunk.length === 0) {
          this.sawEof = true;
          this.eofOffset = Math.min(this.eofOffset, offset);
          this.ranges.length = 0;
        } else {
          this.ready.set(offset, chunk);
          if (chunk.length < length && !this.sawEof) {
            this.ranges.unshift({ start: offset + chunk.length, end: offset + length });
          }
        }
        this.drain();
        this.pump();
      },
      (err) => {
        this.outstanding--;
        this.inFlightBytes = Math.max(0, this.inFlightBytes - length);
        if (this.destroyed) return;
        this.destroy(this.normalizeError(err));
      },
    );
  }

  private drain(): void {
    while (!this.needPush) {
      if (this.nextPush >= this.eofOffset) break;
      const chunk = this.ready.get(this.nextPush);
      if (!chunk) break;
      this.ready.delete(this.nextPush);
      this.nextPush += chunk.length;
      if (!this.push(chunk)) {
        this.needPush = true;
        return;
      }
    }
    if (this.outstanding === 0 && !this.waitingForCredit) {
      if (this.sawEof) {
        for (const offset of this.ready.keys()) {
          if (offset >= this.eofOffset) this.ready.delete(offset);
        }
      }
      if (this.ready.size === 0 && (this.sawEof || this.ranges.length === 0)) {
        this.completed = true;
        this.push(null);
      }
    }
  }

  _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    const handle = this.handle;
    this.handle = null;
    if (!handle) {
      callback(err);
      return;
    }
    handle.close().then(
      () => callback(err),
      (closeErr) => callback(err ?? this.normalizeError(closeErr)),
    );
  }
}

class PipelinedSmbWriteStream extends Writable implements SmbPipelinedWriteStream {
  committed = false;
  private handle: SmbFileHandle | null;
  private readonly window: number;
  private readonly chunkSize: number;
  private readonly supportsMultiCredit: boolean;
  private readonly targetCredits: number;
  private readonly normalizeError: (err: unknown) => Error;
  private pos: number;
  private acked: number;
  private readonly entries: { end: number; done: boolean }[] = [];
  private front = 0;
  private outstanding = 0;
  private slotWake: (() => void) | null = null;
  private finalCallback: ((error?: Error | null) => void) | null = null;
  private failure: Error | null = null;

  constructor(handle: SmbFileHandle, options: SmbPipelinedWriteOptions = {}) {
    const window = Math.max(1, options.window ?? SMB_DEFAULT_WINDOW);
    const chunkSize = effectiveChunkSize(
      options.chunkSize ?? SMB_DEFAULT_CHUNK,
      handle.maxWriteSize,
      handle.supportsMultiCredit,
    );
    super({ highWaterMark: chunkSize });
    this.handle = handle;
    this.window = window;
    this.chunkSize = chunkSize;
    this.supportsMultiCredit = handle.supportsMultiCredit;
    this.targetCredits = smbTargetCredits(window, chunkSize, handle.supportsMultiCredit);
    this.normalizeError = options.normalizeError ?? defaultNormalizeError;
    const start = options.start ?? 0;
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
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) {
      callback();
      return;
    }
    let called = false;
    const done = (err?: Error | null): void => {
      if (called) return;
      called = true;
      callback(err);
    };
    void this.dispatchWrite(buf, done);
  }

  private waitForSlot(): Promise<void> {
    return new Promise((resolve) => {
      this.slotWake = resolve;
    });
  }

  private wakeSlot(): void {
    const wake = this.slotWake;
    this.slotWake = null;
    wake?.();
  }

  private async dispatchWrite(buf: Buffer, done: (error?: Error | null) => void): Promise<void> {
    let sliceOffset = 0;
    while (sliceOffset < buf.length) {
      if (this.failure || this.destroyed || !this.handle) {
        done(this.failure ?? new Error("Stream destroyed"));
        return;
      }
      if (this.outstanding >= this.window) {
        await this.waitForSlot();
        if (this.failure || this.destroyed || !this.handle) {
          done(this.failure ?? new Error("Stream destroyed"));
          return;
        }
      }

      const remaining = buf.length - sliceOffset;
      const maxPiece = Math.min(remaining, this.chunkSize);
      const desiredCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(maxPiece / SMB_CREDIT_UNIT)) : 1;

      let reserved: number;
      try {
        reserved = await this.handle.reserveCredits(desiredCharge);
      } catch (err) {
        const error = this.normalizeError(err);
        this.fail(error);
        done(error);
        return;
      }

      if (this.failure || this.destroyed || !this.handle) {
        this.handle?.releaseCredits(reserved);
        done(this.failure ?? new Error("Stream destroyed"));
        return;
      }

      const affordableBytes = this.supportsMultiCredit ? reserved * SMB_CREDIT_UNIT : SMB_CREDIT_UNIT;
      const pieceLen = Math.min(maxPiece, affordableBytes);
      const actualCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(pieceLen / SMB_CREDIT_UNIT)) : 1;
      if (reserved > actualCharge) {
        this.handle.releaseCredits(reserved - actualCharge);
      }

      const piece = buf.subarray(sliceOffset, sliceOffset + pieceLen);
      sliceOffset += pieceLen;
      this.sendPiece(piece, actualCharge);
    }

    if (this.failure || this.destroyed) {
      done(this.failure ?? new Error("Stream destroyed"));
      return;
    }
    if (this.outstanding < this.window) {
      done();
      return;
    }
    await this.waitForSlot();
    if (this.failure || this.destroyed) done(this.failure ?? new Error("Stream destroyed"));
    else done();
  }

  private sendPiece(piece: Buffer, initialReservedCredits: number): void {
    const offset = this.pos;
    const entry = { end: offset + piece.length, done: false };
    this.pos = entry.end;
    this.entries.push(entry);
    this.outstanding++;

    void this.writeFullPiece(offset, piece, initialReservedCredits).then(
      () => {
        this.outstanding--;
        if (this.destroyed || this.failure) return;
        entry.done = true;
        this.advanceAcked();
        this.releaseSlot();
      },
      (err) => {
        this.outstanding--;
        if (this.destroyed || this.failure) return;
        this.fail(this.normalizeError(err));
      },
    );
  }

  private async writeFullPiece(offset: number, piece: Buffer, initialReservedCredits: number): Promise<void> {
    const handle = this.handle;
    if (!handle) throw new Error("Stream destroyed");
    let written = await handle.writeChunk(offset, piece, initialReservedCredits, this.targetCredits);
    if (written <= 0) throw new Error("SMB WRITE returned zero bytes");
    while (written < piece.length) {
      if (this.destroyed || this.failure || !this.handle) throw this.failure ?? new Error("Stream destroyed");
      const rest = piece.subarray(written);
      const desiredCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(rest.length / SMB_CREDIT_UNIT)) : 1;
      const reserved = await this.handle.reserveCredits(desiredCharge);
      if (this.destroyed || this.failure || !this.handle) {
        this.handle?.releaseCredits(reserved);
        throw this.failure ?? new Error("Stream destroyed");
      }
      const affordableBytes = this.supportsMultiCredit ? reserved * SMB_CREDIT_UNIT : SMB_CREDIT_UNIT;
      const sliceLen = Math.min(rest.length, affordableBytes);
      const actualCharge = this.supportsMultiCredit ? Math.max(1, Math.ceil(sliceLen / SMB_CREDIT_UNIT)) : 1;
      if (reserved > actualCharge) this.handle.releaseCredits(reserved - actualCharge);
      const count = await this.handle.writeChunk(
        offset + written,
        rest.subarray(0, sliceLen),
        actualCharge,
        this.targetCredits,
      );
      if (count <= 0) throw new Error("SMB WRITE returned zero bytes");
      written += count;
    }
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
    if (this.outstanding < this.window) this.wakeSlot();
    if (this.finalCallback && this.outstanding === 0) this.finish();
  }

  private fail(err: Error): void {
    if (this.failure) return;
    this.failure = err;
    this.wakeSlot();
    if (this.finalCallback) {
      const cb = this.finalCallback;
      this.finalCallback = null;
      cb(err);
    } else if (!this.destroyed) {
      this.destroy(err);
    }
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
    handle.close().then(
      () => {
        this.committed = true;
        callback();
      },
      (err) => callback(this.normalizeError(err)),
    );
  }

  _destroy(err: Error | null, callback: (error?: Error | null) => void): void {
    this.wakeSlot();
    const handle = this.handle;
    this.handle = null;
    if (!handle) {
      callback(err);
      return;
    }
    handle.close().then(
      () => callback(err),
      (closeErr) => callback(err ?? this.normalizeError(closeErr)),
    );
  }
}

export function createPipelinedSmbReadStream(
  handle: SmbFileHandle,
  options: SmbPipelinedReadOptions = {},
): SmbPipelinedReadStream {
  return new PipelinedSmbReadStream(handle, options);
}

export function createPipelinedSmbWriteStream(
  handle: SmbFileHandle,
  options: SmbPipelinedWriteOptions = {},
): SmbPipelinedWriteStream {
  return new PipelinedSmbWriteStream(handle, options);
}
