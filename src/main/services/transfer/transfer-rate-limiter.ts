/**
 * App-wide transfer pacing.
 *
 * One token bucket backs every running job, so the combined network rate of
 * uploads and downloads stays within the user's speed limit. The bucket allows
 * a short burst up to 50 ms of budget; beyond that each FIFO waiter is released
 * only when the balance is non-negative, which keeps the flow smooth instead of
 * bursty. A chunk is sliced into small grants so the graph and the wire both
 * see a steady stream rather than one large step per file-system chunk.
 *
 * Waits are not stalls: the queue disarms its stall timer through the hooks
 * `createThrottle` calls around each grant. Aborting (pause, cancel, source
 * gone) removes the waiter and frees the budget for everyone else.
 */
import { Transform } from "stream";

const CAPACITY_SECONDS = 0.05;
const SLICE_SECONDS = 0.02;
const MIN_SLICE_BYTES = 4 * 1024;
const MAX_SLICE_BYTES = 1024 * 1024;

export interface LimiterClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

interface Waiter {
  bytes: number;
  resolve(): void;
  reject(reason: unknown): void;
  signal: AbortSignal;
  onAbort(): void;
}

const defaultClock: LimiterClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export class TransferRateLimiter {
  private rateBytesPerSec: number | null = null;
  private tokens = 0;
  private lastRefill: number;
  private waiters: Waiter[] = [];
  private timer: unknown = null;

  constructor(private clock: LimiterClock = defaultClock) {
    this.lastRefill = clock.now();
  }

  /** Bytes per second; null means the limit is off. */
  get rate(): number | null {
    return this.rateBytesPerSec;
  }

  /** Largest piece a throttle should request per grant. */
  sliceBytes(): number {
    const rate = this.rateBytesPerSec;
    if (rate === null) return MAX_SLICE_BYTES;
    return Math.min(MAX_SLICE_BYTES, Math.max(MIN_SLICE_BYTES, Math.round(rate * SLICE_SECONDS)));
  }

  /** Number of jobs currently waiting for budget. */
  get pending(): number {
    return this.waiters.length;
  }

  setRate(bytesPerSecond: number | null): void {
    const now = this.clock.now();
    const wasOff = this.rateBytesPerSec === null;
    this.refill(this.rateBytesPerSec, now);
    this.rateBytesPerSec =
      bytesPerSecond !== null && Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : null;
    this.lastRefill = now;
    if (this.rateBytesPerSec === null) {
      this.tokens = 0;
      this.clearTimer();
      this.resolveAll();
      return;
    }
    const capacity = this.rateBytesPerSec * CAPACITY_SECONDS;
    this.tokens = wasOff ? capacity : Math.min(capacity, Math.max(-this.sliceBytes(), this.tokens));
    this.schedule();
  }

  /** Resolves when the bucket can afford `bytes`; rejects with the signal's reason on abort. */
  acquire(bytes: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const rate = this.rateBytesPerSec;
    if (rate === null) return Promise.resolve();
    this.refill(rate, this.clock.now());
    if (this.waiters.length === 0 && this.tokens >= 0) {
      this.tokens -= bytes;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        bytes,
        resolve,
        reject,
        signal,
        onAbort: () => this.abort(waiter),
      };
      signal.addEventListener("abort", waiter.onAbort, { once: true });
      this.waiters.push(waiter);
      this.schedule();
    });
  }

  private refill(rate: number | null, now: number): void {
    if (rate !== null) {
      const elapsed = Math.max(0, now - this.lastRefill);
      this.tokens = Math.min(rate * CAPACITY_SECONDS, this.tokens + (rate * elapsed) / 1000);
    }
    this.lastRefill = now;
  }

  private abort(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index < 0) return;
    this.waiters.splice(index, 1);
    this.detach(waiter);
    waiter.reject(waiter.signal.reason ?? new Error("Aborted"));
    if (index === 0) this.schedule();
  }

  private pump(): void {
    const rate = this.rateBytesPerSec;
    if (rate === null) {
      this.resolveAll();
      return;
    }
    this.refill(rate, this.clock.now());
    if (this.waiters.length === 0) {
      this.clearTimer();
      return;
    }
    if (this.tokens >= 0) {
      const waiter = this.waiters.shift()!;
      this.detach(waiter);
      this.tokens -= waiter.bytes;
      waiter.resolve();
    }
    this.schedule();
  }

  private schedule(): void {
    this.clearTimer();
    const rate = this.rateBytesPerSec;
    if (rate === null || this.waiters.length === 0) return;
    const delay = this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / rate) * 1000);
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(0, delay),
    );
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private detach(waiter: Waiter): void {
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }

  private resolveAll(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      this.detach(waiter);
      waiter.resolve();
    }
  }
}

export interface ThrottleOptions {
  limiter: TransferRateLimiter;
  /** Remote sides crossed by one payload byte: uploads/downloads 1, server-to-server 2. */
  weight: 1 | 2;
  signal: AbortSignal;
  /** Called before the throttle asks for budget; use to disarm a stall timer. */
  onWait(): void;
  /** Called after a grant; use to re-arm the stall timer. */
  onResume(): void;
}

/** Transform that paces its input through the shared limiter. */
export function createThrottle(opts: ThrottleOptions): Transform {
  const { limiter, weight, signal, onWait, onResume } = opts;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (limiter.rate === null) {
        callback(null, chunk);
        return;
      }
      const run = async (): Promise<void> => {
        let offset = 0;
        while (offset < chunk.length) {
          const size = Math.min(chunk.length - offset, limiter.sliceBytes());
          const piece = chunk.subarray(offset, offset + size);
          onWait();
          await limiter.acquire(piece.length * weight, signal);
          onResume();
          offset += size;
          this.push(piece);
        }
        callback();
      };
      void run().catch((err: unknown) => callback(err as Error));
    },
  });
}

/** One budget for the whole app. */
export const transferRateLimiter = new TransferRateLimiter();
