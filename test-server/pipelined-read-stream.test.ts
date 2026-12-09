import {
  createPipelinedReadStream,
  pipelinedReadLength,
  pipelinedReadWindow,
} from "../src/main/services/sftp/pipelined-streams";
import { describe, expect, test } from "bun:test";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { transferRateLimiter } from "../src/main/services/transfer/transfer-rate-limiter";

const CHUNK = 128 * 1024;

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

function fakeSftp(size: number): { sftp: FakeSftp; maxOutstanding: () => number; lengths: number[] } {
  const handle = Buffer.from("handle");
  let outstanding = 0;
  let max = 0;
  const lengths: number[] = [];
  const sftp: FakeSftp = {
    open(_p, _flags, _mode, cb) {
      setImmediate(() => cb(null, handle));
    },
    read(_handle, buffer, offset, length, position, cb) {
      outstanding++;
      max = Math.max(max, outstanding);
      lengths.push(length);
      setTimeout(() => {
        outstanding--;
        const bytesRead = Math.max(0, Math.min(length, size - position));
        if (bytesRead <= 0) {
          cb(null, 0, buffer.subarray(offset, offset));
          return;
        }
        buffer.fill(7, offset, offset + bytesRead);
        cb(null, bytesRead, buffer.subarray(offset, offset + bytesRead));
      }, 2);
    },
    close(_handle, cb) {
      setImmediate(() => cb(null));
    },
  };
  return { sftp, maxOutstanding: () => max, lengths };
}

describe("pipelined SFTP read stream pacing", () => {
  test("an unpaced read keeps the full window while a limit is on", async () => {
    transferRateLimiter.setRate(2_000_000);
    try {
      const { sftp, maxOutstanding } = fakeSftp(16 * 1024 * 1024);
      const stream = await createPipelinedReadStream(sftp as never, "/file", {});
      await pipeline(
        stream,
        new Writable({
          write(_c, _e, cb) {
            cb();
          },
        }),
      );
      expect(maxOutstanding()).toBe(32);
    } finally {
      transferRateLimiter.setRate(null);
    }
  });

  test("a paced read uses the shared window and rate-scaled read size", async () => {
    const rate = 2_000_000;
    const { sftp, maxOutstanding, lengths } = fakeSftp(16 * 1024 * 1024);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(rate, 1),
      readLength: () => pipelinedReadLength(rate),
    });
    await pipeline(
      stream,
      new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    );
    expect(maxOutstanding()).toBeLessThanOrEqual(5);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(100_000);
  });

  test("a low limit reads in small pieces", async () => {
    const { sftp, lengths } = fakeSftp(16 * 1024 * 1024);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(100_000, 1),
      readLength: () => pipelinedReadLength(100_000),
    });
    await pipeline(
      stream,
      new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    );
    expect(Math.max(...lengths)).toBe(16 * 1024);
  });

  test("an unpaced read sends full chunks", async () => {
    const { sftp, lengths } = fakeSftp(16 * 1024 * 1024);
    const stream = await createPipelinedReadStream(sftp as never, "/file", {});
    await pipeline(
      stream,
      new Writable({
        write(_c, _e, cb) {
          cb();
        },
      }),
    );
    expect(Math.max(...lengths)).toBe(CHUNK);
  });
});
