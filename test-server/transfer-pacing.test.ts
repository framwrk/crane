import { Readable, Writable } from "node:stream";
import { type TransferEndpoint, activePacedReadCount, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { afterEach, describe, expect, test } from "bun:test";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { digestEndpoint } from "../src/main/services/transfer/transfer-verification";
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

function fakeSftp(options: { size?: number; closeNever?: boolean; failRead?: boolean } = {}): {
  sftp: FakeSftp;
  lengths: number[];
  maxOutstanding: () => number;
} {
  const size = options.size ?? 256 * 1024;
  const handle = Buffer.from("handle");
  let outstanding = 0;
  let max = 0;
  const lengths: number[] = [];
  const sftp: FakeSftp = {
    open(_p, _f, _m, cb) {
      setImmediate(() => cb(null, handle));
    },
    read(_h, buffer, offset, length, position, cb) {
      outstanding++;
      max = Math.max(max, outstanding);
      lengths.push(length);
      setTimeout(() => {
        outstanding--;
        if (options.failRead) {
          cb(new Error("channel dropped"), 0, buffer.subarray(offset, offset));
          return;
        }
        const bytesRead = Math.max(0, Math.min(length, size - position));
        if (bytesRead <= 0) {
          cb(null, 0, buffer.subarray(offset, offset));
          return;
        }
        buffer.fill(7, offset, offset + bytesRead);
        cb(null, bytesRead, buffer.subarray(offset, offset + bytesRead));
      }, 2);
    },
    close(_h, cb) {
      if (!options.closeNever) setImmediate(() => cb(null));
    },
  };
  return { sftp, lengths, maxOutstanding: () => max };
}

function endpointFor(sftp: FakeSftp): { endpoint: TransferEndpoint; released: () => boolean } {
  let released = false;
  const lease = { sftp, release: () => (released = true) };
  const sessions = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => lease,
  } as unknown as SessionManager;
  return { endpoint: makeEndpoint(sessions, { kind: "sftp", sessionId: "session" }), released: () => released };
}

function sink(delayMs = 0): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      if (delayMs > 0) setTimeout(callback, delayMs);
      else callback();
    },
  });
}

afterEach(() => {
  transferRateLimiter.setRate(null);
});

describe("SFTP endpoint pacing", () => {
  test("unpaced reads keep 32 x 128 KiB while a limit is on", async () => {
    transferRateLimiter.setRate(2_000_000);
    const { sftp, maxOutstanding, lengths } = fakeSftp({ size: 4 * 1024 * 1024 });
    const { endpoint } = endpointFor(sftp);
    const stream = await endpoint.createReadStream("/file", { paced: false });
    await pipeline(stream, sink());
    expect(maxOutstanding()).toBe(32);
    expect(Math.max(...lengths)).toBe(CHUNK);
    expect(activePacedReadCount()).toBe(0);
  });

  test("paced reads shrink and release the shared counter on completion", async () => {
    transferRateLimiter.setRate(2_000_000);
    const { sftp, maxOutstanding, lengths } = fakeSftp();
    const { endpoint } = endpointFor(sftp);
    const stream = await endpoint.createReadStream("/file", { paced: true });
    expect(activePacedReadCount()).toBe(1);
    await pipeline(stream, sink());
    expect(maxOutstanding()).toBeLessThanOrEqual(4);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(100_000);
    expect(activePacedReadCount()).toBe(0);
  });

  test("three paced streams share the read-ahead and all release", async () => {
    transferRateLimiter.setRate(2_000_000);
    const wallets = [fakeSftp(), fakeSftp(), fakeSftp()];
    const streams = await Promise.all(
      wallets.map(({ sftp }) => endpointFor(sftp).endpoint.createReadStream("/file", { paced: true })),
    );
    expect(activePacedReadCount()).toBe(3);
    await Promise.all(streams.map((stream) => pipeline(stream, sink(3))));
    for (const wallet of wallets) expect(Math.max(...wallet.lengths)).toBeLessThanOrEqual(34_000);
    expect(activePacedReadCount()).toBe(0);
  });

  test("a read error releases the share", async () => {
    transferRateLimiter.setRate(2_000_000);
    const { sftp } = fakeSftp({ failRead: true });
    const { endpoint, released } = endpointFor(sftp);
    const stream = await endpoint.createReadStream("/file", { paced: true });
    await expect(pipeline(stream, sink())).rejects.toThrow("channel dropped");
    expect(released()).toBe(true);
    expect(activePacedReadCount()).toBe(0);
  });

  test("an abort releases the share", async () => {
    transferRateLimiter.setRate(2_000_000);
    const { sftp } = fakeSftp({ closeNever: true });
    const { endpoint, released } = endpointFor(sftp);
    const controller = new AbortController();
    await endpoint.createReadStream("/file", { paced: true, signal: controller.signal });
    expect(activePacedReadCount()).toBe(1);
    controller.abort();
    expect(released()).toBe(true);
    expect(activePacedReadCount()).toBe(0);
  });

  test("P1: a dropped channel whose close never calls back frees the share", async () => {
    transferRateLimiter.setRate(2_000_000);
    const dropped = fakeSftp({ closeNever: true });
    const controller = new AbortController();
    const first = endpointFor(dropped.sftp);
    await first.endpoint.createReadStream("/file", { paced: true, signal: controller.signal });
    expect(activePacedReadCount()).toBe(1);
    // The session manager aborts jobs when the channel goes away; close never
    // reaches the stream, so only finish() can release the share.
    controller.abort();
    expect(activePacedReadCount()).toBe(0);

    const healthy = fakeSftp();
    const second = endpointFor(healthy.sftp);
    const stream = await second.endpoint.createReadStream("/file", { paced: true });
    await pipeline(stream, sink());
    // A single paced stream still gets the full 0.05 s read size.
    expect(Math.max(...healthy.lengths)).toBe(100_000);
  });
});

describe("verification pacing", () => {
  test("digestEndpoint asks for a paced read", async () => {
    let paced: boolean | undefined;
    const endpoint = {
      createReadStream: async (_p: string, options?: { paced?: boolean }) => {
        paced = options?.paced;
        return Readable.from([Buffer.alloc(8)]);
      },
    } as unknown as TransferEndpoint;
    await digestEndpoint(endpoint, "/file", 8, new AbortController().signal, () => {});
    expect(paced).toBe(true);
  });
});
