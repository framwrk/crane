import { PassThrough, Readable } from "node:stream";
import { EventEmitter } from "node:events";
import type { SFTPWrapper } from "ssh2";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";
import assert from "node:assert/strict";
import { createPipelinedWriteStream } from "../src/main/services/sftp/pipelined-streams";
import { digestEndpoint } from "../src/main/services/transfer/transfer-verification";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { pipeline } from "node:stream/promises";
import { test } from "node:test";

function poolFixture(): {
  manager: SessionManager;
  session: { generation: number; pool: { total: number; free: SFTPWrapper[]; waiters: unknown[] } };
} {
  const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
  const session = {
    id: "test",
    generation: 1,
    status: "connected",
    closing: false,
    profile: { concurrency: 1, protocol: "sftp" },
    pool: { total: 0, free: [] as SFTPWrapper[], waiters: [] },
    client: {
      sftp(callback: (err: Error | null, channel: unknown) => void) {
        const channel = Object.assign(new EventEmitter(), { end: () => {} });
        callback(null, channel);
      },
    },
  };
  (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("test", session);
  return { manager, session };
}

test("broken channel wakes pooled waiters, and release is idempotent", async () => {
  const { manager, session } = poolFixture();
  const first = await manager.acquireTransferChannel("test");
  const second = await manager.acquireTransferChannel("test");
  const waiting = manager.acquireTransferChannel("test");
  const rejected = assert.rejects(waiting, /Channel closed/);
  first.release(true);
  first.release(true);
  await rejected;
  assert.equal(session.pool.total, 1);
  const replacement = await manager.acquireTransferChannel("test");
  assert.equal(session.pool.total, 2);
  replacement.release();
  second.release();
  second.release();
  assert.equal(session.pool.free.length, 2);
});

test("aborting a queued transfer channel cancels its waiter", async () => {
  const { manager, session } = poolFixture();
  const first = await manager.acquireTransferChannel("test");
  const second = await manager.acquireTransferChannel("test");
  const controller = new AbortController();
  const waiting = manager.acquireTransferChannel("test", controller.signal);
  const rejected = assert.rejects(waiting, /aborted/i);
  controller.abort();
  await rejected;
  assert.equal(session.pool.waiters.length, 0);
  first.release();
  second.release();
  assert.equal(session.pool.free.length, 2);
});

test("old-generation channel cannot enter the new connection pool", async () => {
  const { manager, session } = poolFixture();
  const old = await manager.acquireTransferChannel("test");
  session.generation++;
  session.pool.total = 0;
  const current = await manager.acquireTransferChannel("test");
  old.release(true);
  assert.equal(session.pool.total, 1);
  current.release();
  assert.equal(session.pool.free.length, 1);
});

test("FTP download waits for server confirmation after data EOF", async () => {
  let broken = false;
  const manager = {
    protocol: () => "ftp",
    acquireFtpClient: async () => ({
      client: {
        downloadTo: async (sink: PassThrough) => {
          sink.end(Buffer.from("payload"));
          await new Promise((r) => setTimeout(r, 10));
          throw new Error("426 Transfer aborted by server");
        },
      },
      release: (failed = false) => {
        broken ||= failed;
      },
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "ftp" });
  const stream = await endpoint.createReadStream("/file");
  await assert.rejects(async () => {
    for await (const chunk of stream) void chunk;
  }, /426/);
  assert(broken);
});

test("canceling an FTP stream disposes its connection without waiting for a reply", async () => {
  let disposed = false;
  const manager = {
    protocol: () => "ftp",
    acquireFtpClient: async () => ({
      client: { downloadTo: () => new Promise(() => {}) },
      release: (broken = false) => {
        disposed ||= broken;
      },
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "ftp" });
  const controller = new AbortController();
  const stream = await endpoint.createReadStream("/file", { signal: controller.signal });
  const closed = new Promise<void>((resolve) => stream.once("close", resolve));
  controller.abort();
  await closed;
  assert(disposed);
});

test("empty FTPS uploads wait for the data TLS handshake before EOF", async () => {
  const socket = Object.assign(new TLSSocket(new Socket()), { secureConnecting: true });
  const client = {
    prepareTransfer: async (context: { dataSocket: TLSSocket }) => {
      assert.equal(context.dataSocket, socket);
      return { code: 229, message: "Passive mode" };
    },
    uploadFrom: async (source: Readable) => {
      await client.prepareTransfer({ dataSocket: socket });
      const result = new Promise<void>((resolve, reject) => {
        source.once("end", () => {
          if (socket.secureConnecting) reject(new Error("EOF interrupted the TLS handshake"));
          else resolve();
        });
        source.resume();
      });
      // Like servers that wait for STOR, finish TLS only after prepareTransfer returns.
      setImmediate(() => {
        socket.secureConnecting = false;
        socket.emit("secureConnect");
      });
      return result;
    },
  };
  const manager = {
    protocol: () => "ftps",
    acquireFtpClient: async () => ({ client, release: () => {} }),
  } as unknown as SessionManager;
  try {
    const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "ftps" });
    await pipeline(Readable.from([]), await endpoint.createWriteStream("/empty"));
  } finally {
    socket.destroy();
  }
});

test("SFTP metadata distinguishes permissions from missing files", async () => {
  let errorCode = 3;
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        lstat: (_p: string, callback: (err: Error) => void) =>
          callback(Object.assign(new Error("Permission denied"), { code: errorCode })),
      },
      release: () => {},
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  await assert.rejects(endpoint.statOrNull("/file"), /Permission/);
  errorCode = 2;
  assert.equal(await endpoint.statOrNull("/missing"), null);
});

test("SFTP replacement never unlinks the original when atomic rename fails", async () => {
  let unlinks = 0;
  let renames = 0;
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        ext_openssh_rename: () => {
          throw new Error("Server does not support this extended request");
        },
        rename: (_from: string, _to: string, callback: (err: Error) => void) => {
          renames++;
          callback(new Error("Destination exists"));
        },
        unlink: () => {
          unlinks++;
        },
      },
      release: () => {},
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  await assert.rejects(endpoint.renameReplacing("/part", "/original"), /Destination exists/);
  assert.equal(renames, 1);
  assert.equal(unlinks, 0);
});

test("aborting a queued SFTP rename never issues the rename", async () => {
  let releaseLease!: () => void;
  let renames = 0;
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: () =>
      new Promise((resolve) => {
        releaseLease = () =>
          resolve({
            sftp: {
              ext_openssh_rename: (_from: string, _to: string, callback: (err: Error | null) => void) => {
                renames++;
                callback(null);
              },
            },
            release: () => {},
          });
      }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  const controller = new AbortController();
  const pending = endpoint.renameReplacing("/part", "/original", { signal: controller.signal });
  controller.abort();
  releaseLease();

  await assert.rejects(pending, /abort/i);
  assert.equal(renames, 0);
});

test("an abort before the fallback rename never issues it", async () => {
  let renames = 0;
  const controller = new AbortController();
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        ext_openssh_rename: (_from: string, _to: string, callback: (err: Error) => void) => {
          callback(new Error("Server does not support this extended request"));
          controller.abort();
        },
        rename: (_from: string, _to: string, callback: (err: Error | null) => void) => {
          renames++;
          callback(null);
        },
      },
      release: () => {},
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });

  await assert.rejects(endpoint.renameReplacing("/part", "/original", { signal: controller.signal }), /abort/i);
  assert.equal(renames, 0);
});

test("FTP replacement renames over the original and never removes it first", async () => {
  const calls: string[] = [];
  const client = {
    protectWhitespace: async (path: string) => path,
    send: async (command: string) => {
      calls.push(command);
      return { code: 200, message: "ok" };
    },
  };
  const manager = {
    protocol: () => "ftp",
    acquireFtpClient: async () => ({ client, release: () => {} }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "ftp" });
  await endpoint.renameReplacing("/part", "/original");
  assert.deepEqual(calls, ["RNFR /part", "RNTO /original"]);
});

test("SFTP upload waits for CLOSE and propagates a late server error", async () => {
  let broken = false;
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        open: (_p: string, _flags: string, _mode: number, callback: (err: Error | null, handle: Buffer) => void) =>
          callback(null, Buffer.from("handle")),
        write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) =>
          callback(null),
        close: (_h: Buffer, callback: (err: Error | null) => void) =>
          setTimeout(() => callback(new Error("Disk quota exceeded on CLOSE")), 10),
      },
      release: (failed = false) => {
        broken ||= failed;
      },
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  await assert.rejects(pipeline(Readable.from(Buffer.from("data")), await endpoint.createWriteStream("/part")), /quota/);
  assert(broken);
});

test("SFTP upload applies mode and mtime on the open handle under CLOSE", async () => {
  const calls: string[] = [];
  let attrs: { mode?: number | string; atime?: number | Date; mtime?: number | Date } = {};
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        open: (_p: string, _f: string, _m: number, callback: (err: Error | null, handle: Buffer) => void) => {
          calls.push("open");
          callback(null, Buffer.from("handle"));
        },
        write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) => {
          calls.push("write");
          callback(null);
        },
        fsetstat: (_h: Buffer, value: typeof attrs, callback: (err: Error | null) => void) => {
          calls.push("fsetstat");
          attrs = value;
          callback(null);
        },
        close: (_h: Buffer, callback: (err: Error | null) => void) => {
          calls.push("close");
          callback(null);
        },
      },
      release: () => {},
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  assert.equal(endpoint.writesMeta, true);
  const stream = await endpoint.createWriteStream("/part", 0o644, { meta: { mtimeMs: 1_700_000_000_000, mode: 0o640 } });
  await pipeline(Readable.from(Buffer.from("data")), stream);
  assert.deepEqual(calls, ["open", "write", "fsetstat", "close"]);
  assert.equal(attrs.mode, 0o640);
  assert.equal(attrs.mtime, 1_700_000_000);
});

test("SFTP upload fails when close-time metadata is rejected", async () => {
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: {
        open: (_p: string, _f: string, _m: number, callback: (err: Error | null, handle: Buffer) => void) =>
          callback(null, Buffer.from("handle")),
        write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) =>
          callback(null),
        fsetstat: (_h: Buffer, _a: unknown, callback: (err: Error | null) => void) => callback(new Error("Permission denied")),
        close: (_h: Buffer, callback: (err: Error | null) => void) => callback(null),
      },
      release: () => {},
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "sftp" });
  const stream = await endpoint.createWriteStream("/part", 0o644, { meta: { mtimeMs: 1, mode: 0o644 } });
  await assert.rejects(pipeline(Readable.from(Buffer.from("data")), stream), /Permission/);
});

test("a late SFTP write failure reports the server error once", async () => {
  const failure = new Error("Disk quota exceeded on WRITE");
  const sftp = {
    open: (_p: string, _f: string, _m: number, callback: (err: Error | null, handle: Buffer) => void) =>
      callback(null, Buffer.from("handle")),
    write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) =>
      setImmediate(() => callback(failure)),
    close: (_h: Buffer, callback: (err: Error | null) => void) => callback(null),
  } as unknown as SFTPWrapper;
  const stream = await createPipelinedWriteStream(sftp, "/part", 0o644);
  await assert.rejects(pipeline(Readable.from(Buffer.from("data")), stream), (err) => err === failure);
  assert.equal(stream.confirmedBytes(), 0);
});

test("an SFTP write failure with a full pipeline does not hang", async () => {
  const failure = new Error("Disk quota exceeded on WRITE");
  const sftp = {
    open: (_p: string, _f: string, _m: number, callback: (err: Error | null, handle: Buffer) => void) =>
      callback(null, Buffer.from("handle")),
    write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) =>
      setImmediate(() => callback(failure)),
    close: (_h: Buffer, callback: (err: Error | null) => void) => callback(null),
  } as unknown as SFTPWrapper;
  const stream = await createPipelinedWriteStream(sftp, "/part", 0o644);
  await assert.rejects(
    pipeline(Readable.from(Array.from({ length: 40 }, () => Buffer.alloc(1024))), stream),
    (err) => err === failure,
  );
  assert.equal(stream.confirmedBytes(), 0);
});

test("a synchronous SFTP write failure reports the original error", async () => {
  const failure = new Error("SFTP channel is closed");
  const sftp = {
    open: (_p: string, _f: string, _m: number, callback: (err: Error | null, handle: Buffer) => void) =>
      callback(null, Buffer.from("handle")),
    write: (_h: Buffer, _b: Buffer, _o: number, _l: number, _pos: number, callback: (err: Error | null) => void) =>
      callback(failure),
    close: (_h: Buffer, callback: (err: Error | null) => void) => callback(null),
  } as unknown as SFTPWrapper;
  const stream = await createPipelinedWriteStream(sftp, "/part", 0o644);
  await assert.rejects(pipeline(Readable.from(Buffer.from("data")), stream), (err) => err === failure);
});

test("canceling an SFTP verification while OPEN hangs discards its channel", async () => {
  let opened!: () => void;
  const opening = new Promise<void>((resolve) => (opened = resolve));
  const releases: boolean[] = [];
  const manager = {
    protocol: () => "sftp",
    acquireTransferChannel: async () => ({
      sftp: { open: () => opened() },
      release: (broken = false) => releases.push(broken),
    }),
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "test" });
  const controller = new AbortController();
  const pending = digestEndpoint(endpoint, "/file", 3, controller.signal, () => {});
  await opening;
  controller.abort(new Error("Canceled verification"));
  await assert.rejects(pending, /Canceled verification/);
  assert.deepEqual(releases, [true]);
});
