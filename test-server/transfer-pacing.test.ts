import { Readable, Writable } from "node:stream";
import { type TransferEndpoint, activePacedReadCount, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createPipelinedReadStream,
  pipelinedLeadBytes,
  pipelinedReadLength,
  pipelinedReadWindow,
} from "../src/main/services/sftp/pipelined-streams";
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

function fakeSftp(
  options: {
    size?: number;
    closeNever?: boolean;
    failRead?: boolean;
    onIssue?: (outstanding: number, length: number) => void;
    delayFor?: (position: number) => number;
    onFirstReadDone?: (issued: number) => void;
  } = {},
): {
  sftp: FakeSftp;
  lengths: number[];
  maxOutstanding: () => number;
} {
  const size = options.size ?? 256 * 1024;
  const handle = Buffer.from("handle");
  let outstanding = 0;
  let issued = 0;
  let firstDone = false;
  let max = 0;
  const lengths: number[] = [];
  const sftp: FakeSftp = {
    open(_p, _f, _m, cb) {
      setImmediate(() => cb(null, handle));
    },
    read(_h, buffer, offset, length, position, cb) {
      outstanding++;
      issued++;
      max = Math.max(max, outstanding);
      lengths.push(length);
      options.onIssue?.(outstanding, length);
      const delay = options.delayFor ? options.delayFor(position) : 2;
      setTimeout(() => {
        outstanding--;
        if (position === 0 && !firstDone) {
          firstDone = true;
          options.onFirstReadDone?.(issued);
        }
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
      }, delay);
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

  test("S1: three endpoint paced streams keep each read within its share", async () => {
    const rate = 2_000_000;
    transferRateLimiter.setRate(rate);
    const holders: { stream: Readable | null }[] = [];
    const budgets: number[] = [];
    const wallets: Array<ReturnType<typeof fakeSftp>> = [];
    for (let i = 0; i < 3; i++) {
      const holder: { stream: Readable | null } = { stream: null };
      holders.push(holder);
      budgets.push(0);
      const index = i;
      wallets.push(
        fakeSftp({
          size: 4 * 1024 * 1024,
          onIssue: (outstanding, length) => {
            const buffered = holder.stream?.readableLength ?? 0;
            budgets[index] = Math.max(budgets[index], outstanding * length + buffered);
          },
        }),
      );
    }
    const streams = await Promise.all(
      wallets.map(({ sftp }) => endpointFor(sftp).endpoint.createReadStream("/file", { paced: true })),
    );
    streams.forEach((stream, i) => {
      holders[i].stream = stream;
    });
    await Promise.all(streams.map((stream) => pipeline(stream, sink(3))));
    const share = rate / 3;
    const lead = share * 0.1;
    const length = Math.min(CHUNK, Math.max(16 * 1024, Math.round(share * 0.05)));
    for (const budget of budgets) expect(budget).toBeLessThanOrEqual(lead + length + 1);
    expect(activePacedReadCount()).toBe(0);
  });

  test("S1: an unpaced stream finishing does not release a paced share", async () => {
    transferRateLimiter.setRate(2_000_000);
    const pacedWallet = fakeSftp({ size: 4 * 1024 * 1024 });
    const paced = await endpointFor(pacedWallet.sftp).endpoint.createReadStream("/file", { paced: true });
    expect(activePacedReadCount()).toBe(1);

    const unpacedWallet = fakeSftp();
    const unpaced = await endpointFor(unpacedWallet.sftp).endpoint.createReadStream("/file", { paced: false });
    await pipeline(unpaced, sink());
    expect(activePacedReadCount()).toBe(1);

    const closed = new Promise<void>((resolve) => paced.once("close", () => resolve()));
    paced.destroy();
    await closed;
    expect(activePacedReadCount()).toBe(0);
  });

  test("S1: out-of-order buffered bytes count against the lead", async () => {
    const rate = 320_000;
    transferRateLimiter.setRate(rate);
    let issuedAtFirstDone = 0;
    const { sftp } = fakeSftp({
      size: 256 * 1024,
      delayFor: (position) => (position === 0 ? 100 : 1),
      onFirstReadDone: (issued) => {
        issuedAtFirstDone = issued;
      },
    });
    const stream = await createPipelinedReadStream(sftp as never, "/file", {
      window: () => pipelinedReadWindow(rate, 1),
      readLength: () => pipelinedReadLength(rate, 1),
      leadBytes: () => pipelinedLeadBytes(rate, 1),
    });
    await pipeline(stream, sink(2));
    // The second read finishes first and waits in the ready map; the lead must
    // stop the pump until the first read lands, so only two reads are issued.
    expect(issuedAtFirstDone).toBe(2);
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
