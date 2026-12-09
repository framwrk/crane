import { type LimiterClock, TransferRateLimiter, createThrottle } from "../src/main/services/transfer/transfer-rate-limiter";
import { describe, expect, test } from "bun:test";
import { finished } from "node:stream/promises";

class ManualClock implements LimiterClock {
  t = 0;
  private seq = 0;
  private timers: { at: number; seq: number; fn: () => void }[] = [];

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const timer = { at: this.t + Math.max(0, ms), seq: this.seq++, fn };
    this.timers.push(timer);
    return timer;
  }

  clearTimeout(handle: unknown): void {
    const index = this.timers.indexOf(handle as { at: number; seq: number; fn: () => void });
    if (index >= 0) this.timers.splice(index, 1);
  }

  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at || a.seq - b.seq)[0];
      if (!due) break;
      this.timers.splice(this.timers.indexOf(due), 1);
      this.t = Math.max(this.t, due.at);
      due.fn();
    }
    this.t = end;
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function drive(clock: ManualClock, end: number, step = 10): Promise<void> {
  while (clock.t < end) {
    clock.advance(Math.min(step, end - clock.t));
    await flush();
  }
}

function grantedBySecond(grants: { t: number; bytes: number }[], second: number): number {
  return grants
    .filter((grant) => grant.t >= second * 1000 && grant.t < (second + 1) * 1000)
    .reduce((sum, grant) => sum + grant.bytes, 0);
}

describe("transfer rate limiter", () => {
  test("T1: two weight-1 streams share one budget for 30 simulated seconds", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(2_000_000);
    const controller = new AbortController();
    const grants: { t: number; bytes: number }[] = [];
    const piece = limiter.sliceBytes();
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted && clock.t < 30_000) {
        await limiter.acquire(piece, controller.signal);
        grants.push({ t: clock.now(), bytes: piece });
      }
    };
    const workers = [worker(), worker()];
    await drive(clock, 30_000);
    controller.abort();
    await Promise.allSettled(workers);

    const total = grants.reduce((sum, grant) => sum + grant.bytes, 0);
    const rate = total / 30;
    expect(rate).toBeLessThanOrEqual(2_040_000);
    expect(rate).toBeGreaterThanOrEqual(1_900_000);
  });

  test("T2: one-second samples stay within 10% after the first two seconds", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(2_000_000);
    const controller = new AbortController();
    const grants: { t: number; bytes: number }[] = [];
    const piece = limiter.sliceBytes();
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted && clock.t < 30_000) {
        await limiter.acquire(piece, controller.signal);
        grants.push({ t: clock.now(), bytes: piece });
      }
    };
    const workers = [worker(), worker()];
    await drive(clock, 30_000);
    controller.abort();
    await Promise.allSettled(workers);

    for (let second = 2; second < 30; second++) {
      const bytes = grantedBySecond(grants, second);
      expect(bytes).toBeLessThanOrEqual(2_200_000);
      expect(bytes).toBeGreaterThanOrEqual(1_600_000);
    }
  });

  test("T2: 0.1 MB/s with 256 KB chunks is sliced into steady pieces", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(100_000);
    const controller = new AbortController();
    const throttle = createThrottle({
      limiter,
      weight: 1,
      signal: controller.signal,
      onWait: () => undefined,
      onResume: () => undefined,
    });
    const pieces: { t: number; bytes: number }[] = [];
    throttle.on("data", (chunk: Buffer) => pieces.push({ t: clock.now(), bytes: chunk.length }));
    const done = finished(throttle);
    throttle.write(Buffer.alloc(256 * 1024));
    throttle.write(Buffer.alloc(256 * 1024));
    throttle.end();
    await drive(clock, 6_000);
    await done;

    expect(pieces.every((piece) => piece.bytes <= 4 * 1024)).toBe(true);
    const total = pieces.reduce((sum, piece) => sum + piece.bytes, 0);
    expect(total).toBe(512 * 1024);
    for (let second = 2; second < 5; second++) {
      const bytes = grantedBySecond(pieces, second);
      expect(bytes).toBeLessThanOrEqual(110 * 1024);
      expect(bytes).toBeGreaterThanOrEqual(90 * 1024);
    }
  });

  test("R1: the throttle keeps one byte of writable buffer", () => {
    const limiter = new TransferRateLimiter(new ManualClock());
    const controller = new AbortController();
    const throttle = createThrottle({
      limiter,
      weight: 1,
      signal: controller.signal,
      onWait: () => undefined,
      onResume: () => undefined,
    });
    expect(throttle.writableHighWaterMark).toBe(1);
  });

  test("T3: weight-2 payload runs at about half the budget", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(2_000_000);
    const controller = new AbortController();
    const grants: { t: number; bytes: number }[] = [];
    const piece = limiter.sliceBytes();
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted && clock.t < 30_000) {
        await limiter.acquire(piece * 2, controller.signal);
        grants.push({ t: clock.now(), bytes: piece });
      }
    };
    const workers = [worker(), worker()];
    await drive(clock, 30_000);
    controller.abort();
    await Promise.allSettled(workers);

    const payloadRate = grants.reduce((sum, grant) => sum + grant.bytes, 0) / 30;
    expect(payloadRate).toBeLessThanOrEqual(1_050_000);
    expect(payloadRate).toBeGreaterThanOrEqual(950_000);
    const chargedRate = payloadRate * 2;
    expect(chargedRate).toBeLessThanOrEqual(2_040_000);
  });

  test("T4: lowering mid-run applies within a second; turning off releases waiters now", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(2_000_000);
    const controller = new AbortController();
    const grants: { t: number; bytes: number }[] = [];
    const piece = limiter.sliceBytes();
    const worker = async (): Promise<void> => {
      while (!controller.signal.aborted && clock.t < 11_100) {
        await limiter.acquire(piece, controller.signal);
        grants.push({ t: clock.now(), bytes: piece });
      }
    };
    const workers = [worker(), worker()];
    await drive(clock, 10_000);
    limiter.setRate(500_000);
    await drive(clock, 11_100);
    controller.abort();
    await Promise.allSettled(workers);

    const windowBytes = grants
      .filter((grant) => grant.t >= 10_100 && grant.t < 11_100)
      .reduce((sum, grant) => sum + grant.bytes, 0);
    expect(windowBytes).toBeLessThanOrEqual(550_000);

    const offClock = new ManualClock();
    const off = new TransferRateLimiter(offClock);
    off.setRate(1_000);
    const release = new AbortController();
    await off.acquire(100, release.signal);
    const pending = off.acquire(1_000_000, release.signal);
    expect(off.pending).toBe(1);
    off.setRate(null);
    await flush();
    await pending;
    expect(off.pending).toBe(0);
  });

  test("T5: aborting a waiter rejects with its reason and frees the budget", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(1_000);
    const reason = new Error("paused");
    const controller = new AbortController();
    await limiter.acquire(100, controller.signal);
    const aborted = limiter.acquire(100, controller.signal);
    let nextGranted = false;
    const next = limiter.acquire(100, new AbortController().signal).then(() => {
      nextGranted = true;
    });
    expect(limiter.pending).toBe(2);
    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);
    expect(limiter.pending).toBe(1);
    // 50 ms of budget must be enough: an aborted waiter must not be charged.
    clock.advance(60);
    await flush();
    expect(nextGranted).toBe(true);
    await next;
    expect(limiter.pending).toBe(0);
  });

  test("G: queued waiters are granted strictly in FIFO order", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(1_000);
    await limiter.acquire(100, new AbortController().signal);
    const order: string[] = [];
    const wait = (name: string): Promise<void> =>
      limiter.acquire(100, new AbortController().signal).then(() => {
        order.push(name);
      });
    const all = [wait("first"), wait("second"), wait("third")];
    await drive(clock, 500);
    await Promise.all(all);
    expect(order).toEqual(["first", "second", "third"]);
  });

  test("H: lowering the rate re-slices a queued grant instead of releasing it whole", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(100_000_000);
    await limiter.acquire(6_000_000, new AbortController().signal);
    const waiter = limiter.acquire(2_000_000, new AbortController().signal);
    expect(limiter.pending).toBe(1);
    limiter.setRate(100_000);
    // Fail instead of hanging if the queued grant never settles.
    expect(await Promise.race([waiter, flush().then(() => "pending" as const)])).toBe("retry");
    expect(limiter.pending).toBe(0);
    const slice = limiter.sliceBytes();
    expect(slice).toBe(4 * 1024);
    let granted = false;
    void limiter.acquire(slice, new AbortController().signal).then(() => {
      granted = true;
    });
    await flush();
    expect(granted).toBe(false);
    clock.advance(60);
    await flush();
    expect(granted).toBe(true);
  });

  test("H: the throttle re-slices after a rate drop instead of pushing the old grant", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(100_000_000);
    await limiter.acquire(6_000_000, new AbortController().signal);
    const controller = new AbortController();
    const throttle = createThrottle({
      limiter,
      weight: 1,
      signal: controller.signal,
      onWait: () => undefined,
      onResume: () => undefined,
    });
    const pieces: { t: number; bytes: number }[] = [];
    throttle.on("data", (chunk: Buffer) => pieces.push({ t: clock.now(), bytes: chunk.length }));
    const done = finished(throttle).catch(() => undefined);
    throttle.write(Buffer.alloc(2_000_000, 1));
    await flush();
    limiter.setRate(100_000);
    await drive(clock, 1_000);

    expect(Math.max(...pieces.map((piece) => piece.bytes))).toBeLessThanOrEqual(4 * 1024);
    expect(pieces.reduce((sum, piece) => sum + piece.bytes, 0)).toBeLessThanOrEqual(110 * 1024);
    controller.abort();
    await done;
  });

  test("E/J: debt and a same-rate setRate do not grant early", async () => {
    const clock = new ManualClock();
    const limiter = new TransferRateLimiter(clock);
    limiter.setRate(100_000);
    // Bucket is 5 KB; asking for 20 KB leaves 15 KB of debt.
    await limiter.acquire(20_000, new AbortController().signal);
    let granted = false;
    const waiter = limiter.acquire(1_000, new AbortController().signal).then(() => {
      granted = true;
    });
    clock.advance(50);
    limiter.setRate(100_000);
    clock.advance(50);
    await flush();
    expect(granted).toBe(false);
    clock.advance(60);
    await flush();
    expect(granted).toBe(true);
    await waiter;
  });
});
