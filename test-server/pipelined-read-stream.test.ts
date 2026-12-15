import {
  createPipelinedReadStream,
  pipelinedLeadBytes,
  pipelinedReadLength,
  pipelinedReadWindow,
} from "../src/main/services/sftp/pipelined-streams";
import { createThrottle, transferRateLimiter } from "../src/main/services/transfer/transfer-rate-limiter";
import { describe, expect, test } from "bun:test";
import type { Readable } from "node:stream";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

const CHUNK = 128 * 1024;
const MB = 1024 * 1024;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FakeSftp {
  open: (p: string, flags: string, mode: number, cb: (err: Error | null, handle: Buffer) => void) => void;
  read: (
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    cb: (err: Error | null, bytesRead: number, data: Buffer) => void,
  ) => void;
  close: (handle: Buffer, cb: (err: Error | null) => void) => void;
}

function fakeSftp(
  size: number,
  options: { delayMs?: number; onIssue?: (outstanding: number, length: number) => void } = {},
): { sftp: FakeSftp; maxOutstanding: () => number; lengths: number[] } {
  const handle = Buffer.from("handle");
  let outstanding = 0;
  let max = 0;
  const lengths: number[] = [];
  const delay = options.delayMs ?? 2;
  const sftp: FakeSftp = {
    open(_p, _flags, _mode, cb) {
      setImmediate(() => cb(null, handle));
    },
    read(_handle, buffer, offset, length, position, cb) {
      outstanding++;
      max = Math.max(max, outstanding);
      lengths.push(length);
      options.onIssue?.(outstanding, length);
      setTimeout(() => {
        outstanding--;
        const bytesRead = Math.max(0, Math.min(length, size - position));
        if (bytesRead <= 0) {
          cb(null, 0, buffer.subarray(offset, offset));
          return;
        }
        buffer.fill(7, offset, offset + bytesRead);
        cb(null, bytesRead, buffer.subarray(offset, offset + bytesRead));
      }, delay);
    },
    close(_handle, cb) {
      setImmediate(() => cb(null));
    },
  };
  return { sftp, maxOutstanding: () => max, lengths };
}

function slowSink(delayMs: number): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      setTimeout(callback, delayMs);
    },
  });
}

describe("pipelined SFTP read stream pacing", () => {
  test("an unpaced read keeps the full window while a limit is on", async () => {
    transferRateLimiter.setRate(2_000_000);
    try {
      const { sftp, maxOutstanding } = fakeSftp(16 * MB);
      const stream = await createPipelinedReadStream(sftp as never, "/file", {});
      await pipeline(stream, slowSink(0));
      expect(maxOutstanding()).toBe(32);
    } finally {
      transferRateLimiter.setRate(null);
    }
  });

  test("a paced read uses the shared window and rate-scaled read size", async () => {
    const rate = 2_000_000;
    const { sftp, maxOutstanding, lengths } = fakeSftp(16 * MB);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(rate, 1),
      readLength: () => pipelinedReadLength(rate, 1),
      leadBytes: () => pipelinedLeadBytes(rate, 1),
    });
    await pipeline(stream, slowSink(0));
    expect(maxOutstanding()).toBeLessThanOrEqual(2);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(100_000);
  });

  test("a low limit reads in small pieces", async () => {
    const { sftp, lengths } = fakeSftp(16 * MB);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(100_000, 1),
      readLength: () => pipelinedReadLength(100_000, 1),
      leadBytes: () => pipelinedLeadBytes(100_000, 1),
    });
    await pipeline(stream, slowSink(0));
    expect(Math.max(...lengths)).toBe(16 * 1024);
  });

  test("keeps a request in flight when buffered bytes fill the lead", async () => {
    // Reproduces a stall: a full buffer plus no outstanding read left the
    // stream waiting for a _read that never came.
    const { sftp } = fakeSftp(256 * 1024);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => 1,
      readLength: () => 16 * 1024,
      leadBytes: () => 24 * 1024,
    });
    let bytes = 0;
    const sink = new Writable({
      write(chunk: Buffer, _e, cb) {
        bytes += chunk.length;
        setTimeout(cb, 5);
      },
    });
    const done = pipeline(stream, sink).then(
      () => "done",
      () => "error",
    );
    const result = await Promise.race([done, new Promise((resolve) => setTimeout(() => resolve("timeout"), 5000))]);
    expect(result).toBe("done");
    expect(bytes).toBe(256 * 1024);
  });

  test("an unpaced read sends full chunks", async () => {
    const { sftp, lengths } = fakeSftp(16 * MB);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {});
    await pipeline(stream, slowSink(0));
    expect(Math.max(...lengths)).toBe(CHUNK);
  });

  test("R3: a paced stream buffers 16 KiB, not a whole chunk", async () => {
    const { sftp } = fakeSftp(64 * 1024);
    const paced = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(2_000_000, 1),
      readLength: () => pipelinedReadLength(2_000_000, 1),
      leadBytes: () => pipelinedLeadBytes(2_000_000, 1),
    });
    expect(paced.readableHighWaterMark).toBe(16 * 1024);
    paced.destroy();

    const unpaced = await createPipelinedReadStream(sftp as never, "/file", {});
    expect(unpaced.readableHighWaterMark).toBe(CHUNK);
    unpaced.destroy();
  });

  test("R3: one stream's read-ahead stays under the share lead plus one read", async () => {
    const rate = 2_000_000;
    const holder: { stream: Readable | null } = { stream: null };
    let maxBudget = 0;
    const { sftp } = fakeSftp(8 * MB, {
      onIssue: (outstanding, length) => {
        const buffered = holder.stream?.readableLength ?? 0;
        maxBudget = Math.max(maxBudget, outstanding * length + buffered);
      },
    });
    const lead = pipelinedLeadBytes(rate, 1);
    const length = pipelinedReadLength(rate, 1);
    holder.stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(rate, 1),
      readLength: () => pipelinedReadLength(rate, 1),
      leadBytes: () => pipelinedLeadBytes(rate, 1),
    });
    await pipeline(holder.stream, slowSink(3));
    expect(maxBudget).toBeLessThanOrEqual(lead + length + 1);
  });

  test("R3: three streams share the lead without exceeding it each", async () => {
    const rate = 2_000_000;
    const holders: { stream: Readable | null }[] = [];
    const budgets: number[] = [];
    const streams: Readable[] = [];
    for (let i = 0; i < 3; i++) {
      const holder: { stream: Readable | null } = { stream: null };
      holders.push(holder);
      budgets.push(0);
      const index = i;
      const { sftp } = fakeSftp(4 * MB, {
        onIssue: (outstanding, length) => {
          const buffered = holder.stream?.readableLength ?? 0;
          budgets[index] = Math.max(budgets[index], outstanding * length + buffered);
        },
      });
      const stream = await createPipelinedReadStream(sftp as never, "/file", {
        window: () => pipelinedReadWindow(rate, 3),
        readLength: () => pipelinedReadLength(rate, 3),
        leadBytes: () => pipelinedLeadBytes(rate, 3),
      });
      holder.stream = stream;
      streams.push(stream);
    }
    await Promise.all(streams.map((stream) => pipeline(stream, slowSink(3))));
    const lead = (rate / 3) * 0.1;
    const length = pipelinedReadLength(rate, 3);
    for (const budget of budgets) expect(budget).toBeLessThanOrEqual(lead + length + 1);
  });

  test("R2: three paced streams at 1 MB/s on an 80 ms RTT keep at least 95%", async () => {
    const rate = 1_000_000;
    const count = 3;
    transferRateLimiter.setRate(rate);
    const controllers: AbortController[] = [];
    const pipelines: Promise<void>[] = [];
    let delivered = 0;
    try {
      for (let i = 0; i < count; i++) {
        const controller = new AbortController();
        controllers.push(controller);
        const { sftp } = fakeSftp(8 * MB, { delayMs: 80 });
        const stream = await createPipelinedReadStream(sftp as never, "/file", {
          window: () => pipelinedReadWindow(rate, count),
          readLength: () => pipelinedReadLength(rate, count),
          leadBytes: () => pipelinedLeadBytes(rate, count),
        });
        const throttle = createThrottle({
          limiter: transferRateLimiter,
          weight: 1,
          signal: controller.signal,
          onWait: () => undefined,
          onResume: () => undefined,
        });
        const sink = new Writable({
          write(chunk: Buffer, _encoding, callback) {
            delivered += chunk.length;
            callback();
          },
        });
        pipelines.push(pipeline(stream, throttle, sink).catch(() => undefined));
      }
      await sleep(2000);
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(pipelines);
      transferRateLimiter.setRate(null);
    }
    expect(delivered).toBeGreaterThanOrEqual(0.95 * 2 * rate);
  });

  test("R1: four paced streams at 0.1 MB/s keep one throttle's worth of read-ahead", async () => {
    const rate = 100_000;
    const count = 4;
    transferRateLimiter.setRate(rate);
    const controllers: AbortController[] = [];
    const pipelines: Promise<void>[] = [];
    let issued = 0;
    let delivered = 0;
    let maxGap = 0;
    const sampler = setInterval(() => {
      maxGap = Math.max(maxGap, issued - delivered);
    }, 20);
    try {
      for (let i = 0; i < count; i++) {
        const controller = new AbortController();
        controllers.push(controller);
        const { sftp } = fakeSftp(4 * MB, {
          onIssue: (_outstanding, length) => {
            issued += length;
          },
        });
        const stream = await createPipelinedReadStream(sftp as never, "/file", {
          window: () => pipelinedReadWindow(rate, count),
          readLength: () => pipelinedReadLength(rate, count),
          leadBytes: () => pipelinedLeadBytes(rate, count),
        });
        const throttle = createThrottle({
          limiter: transferRateLimiter,
          weight: 1,
          signal: controller.signal,
          onWait: () => undefined,
          onResume: () => undefined,
        });
        const sink = new Writable({
          write(chunk: Buffer, _encoding, callback) {
            delivered += chunk.length;
            callback();
          },
        });
        pipelines.push(pipeline(stream, throttle, sink).catch(() => undefined));
      }
      await sleep(2500);
    } finally {
      clearInterval(sampler);
      for (const controller of controllers) controller.abort();
      await Promise.allSettled(pipelines);
      transferRateLimiter.setRate(null);
    }
    expect(maxGap).toBeLessThanOrEqual(160 * 1024);
  });
});
