import { Readable, Writable } from "node:stream";
import { type SFTPWrapper, Server as SshServer, utils } from "ssh2";
import { type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import {
  createPipelinedReadStream,
  createPipelinedWriteStream,
  pipelinedLeadBytes,
  pipelinedReadLength,
  pipelinedReadWindow,
} from "../src/main/services/sftp/pipelined-streams";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { EventEmitter } from "node:events";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { tmpdir } from "node:os";
import { transferRateLimiter } from "../src/main/services/transfer/transfer-rate-limiter";

const { STATUS_CODE } = utils.sftp;

const HOST_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

afterEach(() => {
  transferRateLimiter.setRate(null);
});

function sha256File(path: string): Promise<string> {
  return fs.readFile(path).then((buf) => createHash("sha256").update(buf).digest("hex"));
}

async function startLocalSftpServer(
  root: string,
  ident = "OpenSSH_9.6",
): Promise<{ port: number; channelCount: () => number; close: () => Promise<void> }> {
  let channels = 0;
  const openHandles = new Set<fs.FileHandle>();
  const closeHandle = async (fd: fs.FileHandle): Promise<void> => {
    if (!openHandles.delete(fd)) return;
    await fd.close().catch(() => {});
  };
  const toLocal = (remotePath: string): string => {
    if (remotePath === "." || remotePath === "" || remotePath === "/") return root;
    if (remotePath.startsWith(root)) return remotePath;
    return join(root, remotePath.replace(/^\/+/, ""));
  };
  const statAttrs = (
    st: Awaited<ReturnType<typeof fs.lstat>>,
  ): { mode: number; uid: number; gid: number; size: number; atime: number; mtime: number } => ({
    mode: Number(st.mode),
    uid: Number(st.uid),
    gid: Number(st.gid),
    size: Number(st.size),
    atime: Math.floor(Number(st.atimeMs) / 1000),
    mtime: Math.floor(Number(st.mtimeMs) / 1000),
  });

  const server = new SshServer({ hostKeys: [HOST_KEY], ident }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "crane" && ctx.password === "secret") ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("ready", () => {
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        session.on("sftp", (acceptSftp) => {
          channels++;
          const sftp = acceptSftp();
          let nextHandleId = 1;
          const openFiles = new Map<string, fs.FileHandle>();
          const openDirs = new Map<
            string,
            { entries: { filename: string; longname: string; attrs: ReturnType<typeof statAttrs> }[]; read: boolean }
          >();
          const keyOf = (h: Buffer): string => h.toString("hex");

          sftp.on("close", () => {
            for (const fd of openFiles.values()) void closeHandle(fd);
            openFiles.clear();
            openDirs.clear();
          });
          sftp.on("REALPATH", (reqid, reqPath) => {
            sftp.name(reqid, [
              {
                filename: toLocal(reqPath),
                longname: toLocal(reqPath),
                attrs: { mode: 0o040755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 },
              },
            ]);
          });
          const handleStat = (reqid: number, reqPath: string, follow: boolean): void => {
            void (follow ? fs.stat(toLocal(reqPath)) : fs.lstat(toLocal(reqPath))).then(
              (st) => sftp.attrs(reqid, statAttrs(st)),
              (err: NodeJS.ErrnoException) =>
                sftp.status(reqid, err.code === "ENOENT" ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE),
            );
          };
          sftp.on("LSTAT", (reqid, reqPath) => handleStat(reqid, reqPath, false));
          sftp.on("STAT", (reqid, reqPath) => handleStat(reqid, reqPath, true));
          sftp.on("MKDIR", (reqid, reqPath) => {
            void fs.mkdir(toLocal(reqPath)).then(
              () => sftp.status(reqid, STATUS_CODE.OK),
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });
          sftp.on("OPENDIR", (reqid, reqPath) => {
            const local = toLocal(reqPath);
            void fs.readdir(local).then(
              async (names) => {
                const entries = await Promise.all(
                  names.map(async (filename) => ({
                    filename,
                    longname: filename,
                    attrs: statAttrs(await fs.lstat(join(local, filename))),
                  })),
                );
                const handle = Buffer.alloc(4);
                handle.writeUInt32BE(nextHandleId++, 0);
                openDirs.set(keyOf(handle), { entries, read: false });
                sftp.handle(reqid, handle);
              },
              () => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE),
            );
          });
          sftp.on("READDIR", (reqid, handle) => {
            const dir = openDirs.get(keyOf(handle));
            if (!dir) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            if (dir.read || dir.entries.length === 0) {
              sftp.status(reqid, STATUS_CODE.EOF);
              return;
            }
            dir.read = true;
            sftp.name(reqid, dir.entries);
          });
          sftp.on("OPEN", (reqid, filename, flags) => {
            const flagStr = utils.sftp.flagsToString(flags) ?? "w";
            void fs.open(toLocal(filename), flagStr).then(
              (fd) => {
                openHandles.add(fd);
                const handle = Buffer.alloc(4);
                handle.writeUInt32BE(nextHandleId++, 0);
                openFiles.set(keyOf(handle), fd);
                sftp.handle(reqid, handle);
              },
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });
          sftp.on("READ", (reqid, handle, offset, length) => {
            const fd = openFiles.get(keyOf(handle));
            if (!fd) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            const buf = Buffer.allocUnsafe(length);
            void fd.read(buf, 0, length, offset).then(
              ({ bytesRead }) => {
                if (bytesRead === 0) sftp.status(reqid, STATUS_CODE.EOF);
                else sftp.data(reqid, buf.subarray(0, bytesRead));
              },
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });
          sftp.on("WRITE", (reqid, handle, offset, data) => {
            const fd = openFiles.get(keyOf(handle));
            if (!fd) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            void fd.write(data, 0, data.length, offset).then(
              () => sftp.status(reqid, STATUS_CODE.OK),
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });
          sftp.on("FSETSTAT", (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on("SETSTAT", (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on("CLOSE", (reqid, handle) => {
            const key = keyOf(handle);
            if (openDirs.delete(key)) {
              sftp.status(reqid, STATUS_CODE.OK);
              return;
            }
            const fd = openFiles.get(key);
            if (!fd) {
              sftp.status(reqid, STATUS_CODE.OK);
              return;
            }
            openFiles.delete(key);
            void closeHandle(fd).then(() => sftp.status(reqid, STATUS_CODE.OK));
          });
          sftp.on("REMOVE", (reqid, reqPath) => {
            void fs.rm(toLocal(reqPath), { force: true }).then(
              () => sftp.status(reqid, STATUS_CODE.OK),
              () => sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE),
            );
          });
          sftp.on("RENAME", (reqid, oldPath, newPath) => {
            void fs.rename(toLocal(oldPath), toLocal(newPath)).then(
              () => sftp.status(reqid, STATUS_CODE.OK),
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });
        });
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as AddressInfo).port,
    channelCount: () => channels,
    close: async () => {
      await Promise.all([...openHandles].map((fd) => closeHandle(fd)));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe("SFTP channel multiplexing", () => {
  test("acquireSharedTransferChannel multiplexes concurrent callers onto one channel and coalesces opens", async () => {
    let opened = 0;
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const session = {
      id: "mux",
      generation: 1,
      status: "connected",
      closing: false,
      profile: { concurrency: 4, protocol: "sftp" },
      pool: { total: 0, free: [] as SFTPWrapper[], waiters: [] },
      client: {
        sftp(callback: (err: Error | null, channel: unknown) => void) {
          opened++;
          const channel = Object.assign(new EventEmitter(), { end: () => {} });
          setTimeout(() => callback(null, channel), 10);
        },
      },
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("mux", session);

    const leases = await Promise.all(Array.from({ length: 12 }, () => manager.acquireSharedTransferChannel("mux")));
    expect(opened).toBe(1);
    expect(session.pool.total).toBe(1);
    for (const lease of leases) expect(lease.sftp).toBe(leases[0].sftp);

    for (const lease of leases) lease.release();
    expect(session.pool.total).toBe(1);
  });

  test("evicting a broken shared channel closes it and lets subsequent callers open a fresh channel", async () => {
    let opened = 0;
    let ended = 0;
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const session = {
      id: "mux-evict",
      generation: 1,
      status: "connected",
      closing: false,
      profile: { concurrency: 2, protocol: "sftp" },
      pool: { total: 0, free: [] as SFTPWrapper[], waiters: [] },
      client: {
        sftp(callback: (err: Error | null, channel: unknown) => void) {
          opened++;
          const channel = Object.assign(new EventEmitter(), {
            end: () => {
              ended++;
              channel.emit("close");
            },
          });
          callback(null, channel);
        },
      },
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("mux-evict", session);

    const a = await manager.acquireSharedTransferChannel("mux-evict");
    const b = await manager.acquireSharedTransferChannel("mux-evict");
    expect(a.sftp).toBe(b.sftp);
    a.release(true);
    b.release(false);
    expect(ended).toBe(1);
    expect(session.pool.total).toBe(0);

    const fresh = await manager.acquireSharedTransferChannel("mux-evict");
    expect(opened).toBe(2);
    expect(fresh.sftp).not.toBe(a.sftp);
    fresh.release();
    expect(session.pool.total).toBe(1);
  });

  test("exclusive acquireTransferChannel reclaims an idle shared channel when at pool capacity", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const session = {
      id: "mux-reclaim",
      generation: 1,
      status: "connected",
      closing: false,
      profile: { concurrency: 1, protocol: "sftp" }, // pool size = 2
      pool: { total: 0, free: [] as SFTPWrapper[], waiters: [] },
      client: {
        sftp(callback: (err: Error | null, channel: unknown) => void) {
          const channel = Object.assign(new EventEmitter(), { end: () => {} });
          callback(null, channel);
        },
      },
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("mux-reclaim", session);

    const shared = await manager.acquireSharedTransferChannel("mux-reclaim");
    shared.release();
    expect(session.pool.total).toBe(1);

    const excl1 = await manager.acquireTransferChannel("mux-reclaim");
    const excl2 = await manager.acquireTransferChannel("mux-reclaim");
    expect(session.pool.total).toBe(2);
    expect(excl2.sftp).toBe(shared.sftp);
    excl1.release();
    excl2.release();
    expect(session.pool.free.length).toBe(2);
  });

  test("SftpEndpoint.mkdirp caches confirmed directories and skips redundant lstat on children", async () => {
    const ops: string[] = [];
    const existing = new Set<string>(["/root"]);
    const sftp = {
      lstat(p: string, cb: (err: Error | null, attrs?: { mode: number; size: number; mtime: number }) => void) {
        ops.push(`lstat:${p}`);
        if (existing.has(p)) cb(null, { mode: 0o040755, size: 0, mtime: 0 });
        else cb(Object.assign(new Error("ENOENT"), { code: 2 }));
      },
      mkdir(p: string, cb: (err: Error | null) => void) {
        ops.push(`mkdir:${p}`);
        existing.add(p);
        cb(null);
      },
    };
    const manager = {
      protocol: () => "sftp",
      acquireSharedTransferChannel: async () => ({ sftp, release: () => {} }),
      acquireTransferChannel: async () => ({ sftp, release: () => {} }),
    } as unknown as SessionManager;
    const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId: "s" });

    await endpoint.mkdirp("/root");
    await endpoint.mkdirp("/root"); // cached -> 0 ops
    await endpoint.mkdirp("/root/a"); // parent cached -> direct mkdir, no lstat!
    await endpoint.mkdirp("/root/a/b"); // parent cached -> direct mkdir, no lstat!

    expect(ops).toEqual(["lstat:/root", "mkdir:/root/a", "mkdir:/root/a/b"]);
  });
});

describe("SFTP write chunk slicing and read stream unpaced behavior", () => {
  test("WriteStream slices 256 KiB chunks to <= _maxWriteLen for OpenSSH and non-OpenSSH servers", async () => {
    for (const maxWriteLen of [260_096, 31_952]) {
      const payload = randomBytes(512 * 1024 + 137);
      const written = Buffer.alloc(payload.length);
      const writeSizes: number[] = [];
      let outstanding = 0;
      let maxOutstanding = 0;

      const sftp = {
        _maxWriteLen: maxWriteLen,
        open: (_p: string, _f: string, _m: number, cb: (err: Error | null, handle: Buffer) => void) =>
          cb(null, Buffer.from("h")),
        write: (_h: Buffer, buf: Buffer, off: number, len: number, pos: number, cb: (err: Error | null) => void) => {
          expect(len).toBeLessThanOrEqual(maxWriteLen);
          writeSizes.push(len);
          outstanding++;
          maxOutstanding = Math.max(maxOutstanding, outstanding);
          buf.copy(written, pos, off, off + len);
          setTimeout(() => {
            outstanding--;
            cb(null);
          }, 2);
        },
        close: (_h: Buffer, cb: (err: Error | null) => void) => cb(null),
      } as unknown as SFTPWrapper;

      const stream = await createPipelinedWriteStream(sftp, "/part", 0o644);
      const chunks = [payload.subarray(0, 256 * 1024), payload.subarray(256 * 1024, 512 * 1024), payload.subarray(512 * 1024)];
      await pipeline(Readable.from(chunks), stream);

      expect(stream.committed).toBe(true);
      expect(stream.confirmedBytes()).toBe(payload.length);
      expect(written.equals(payload)).toBe(true);
      expect(maxOutstanding).toBeGreaterThan(1);
      expect(Math.max(...writeSizes)).toBeLessThanOrEqual(maxWriteLen);
    }
  });

  test("ReadStream uses CHUNK highWaterMark when speed limit is off (leadBytes returns Infinity)", async () => {
    const sftp = {
      open: (_p: string, _f: string, _m: number, cb: (err: Error | null, handle: Buffer) => void) => cb(null, Buffer.from("h")),
      read: (
        _h: Buffer,
        buf: Buffer,
        off: number,
        len: number,
        pos: number,
        cb: (err: Error | null, n: number, data: Buffer) => void,
      ) => {
        const total = 512 * 1024;
        const n = Math.max(0, Math.min(len, total - pos));
        setImmediate(() => cb(null, n, buf.subarray(off, off + n)));
      },
      close: (_h: Buffer, cb: (err: Error | null) => void) => cb(null),
    } as unknown as SFTPWrapper;

    const stream = await createPipelinedReadStream(sftp, "/file", {
      window: () => pipelinedReadWindow(null, 1),
      readLength: () => pipelinedReadLength(null, 1),
      leadBytes: () => pipelinedLeadBytes(null, 1),
    });
    expect(stream.readableHighWaterMark).toBe(128 * 1024);
    await pipeline(
      stream,
      new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      }),
    );
    expect(stream.completed).toBe(true);
  });
});

describe("Parallel directory tree operations", () => {
  test("enumerate, detectConflicts, and mkdirp run sibling directories in parallel with parents before children", async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-tree-par-")));
    const srcRoot = join(root, "src");
    const dstRoot = join(root, "dst");
    await fs.mkdir(join(srcRoot, "tree"), { recursive: true });
    await fs.mkdir(dstRoot, { recursive: true });
    for (let i = 0; i < 6; i++) {
      await fs.mkdir(join(srcRoot, "tree", `dir-${i}`), { recursive: true });
      await fs.writeFile(join(srcRoot, "tree", `dir-${i}`, "f.txt"), `file-${i}`);
    }

    const baseLocal = makeEndpoint({} as SessionManager, { kind: "local" });
    let listActive = 0;
    let maxListActive = 0;
    let mkdirActive = 0;
    let maxMkdirActive = 0;
    const mkdirOrder: string[] = [];

    const wrapMux = (delayMs: number): TransferEndpoint => ({
      supportsRanges: true,
      supportsMultiplexing: true,
      statOrNull: (p) => baseLocal.statOrNull(p),
      createReadStream: (p, opts) => baseLocal.createReadStream(p, opts),
      createWriteStream: (p, mode, opts) => baseLocal.createWriteStream(p, mode, opts),
      setMeta: (p, meta) => baseLocal.setMeta(p, meta),
      renameReplacing: (from, to, opts) => baseLocal.renameReplacing(from, to, opts),
      removeFile: (p) => baseLocal.removeFile(p),
      dispose: () => baseLocal.dispose(),
      listEntries: async (dir) => {
        listActive++;
        maxListActive = Math.max(maxListActive, listActive);
        await new Promise((r) => setTimeout(r, delayMs));
        try {
          return await baseLocal.listEntries(dir);
        } finally {
          listActive--;
        }
      },
      mkdirp: async (p) => {
        mkdirActive++;
        maxMkdirActive = Math.max(maxMkdirActive, mkdirActive);
        mkdirOrder.push(p);
        await new Promise((r) => setTimeout(r, delayMs));
        try {
          await baseLocal.mkdirp(p);
        } finally {
          mkdirActive--;
        }
      },
    });

    const sessions = {
      status: () => "connected",
      transferConcurrency: () => 4,
    } as unknown as SessionManager;
    let resolveDone!: (s: TransferJobSnapshot) => void;
    const done = new Promise<TransferJobSnapshot>((r) => (resolveDone = r));
    const queue = new TransferQueue(
      sessions,
      {
        onUpdate: () => {},
        onConflict: (p) => queue.resolveConflict(p.jobId, "replace", true),
        record: (s) => resolveDone(s),
      },
      4,
      () => wrapMux(15),
    );

    try {
      queue.enqueue({
        from: { kind: "sftp", sessionId: "s1" },
        to: { kind: "sftp", sessionId: "s2" },
        sourceBase: srcRoot,
        destDir: dstRoot,
        names: ["tree"],
      });
      const result = await done;
      expect(result.state).toBe("completed");
      expect(result.doneFiles).toBe(6);
      expect(maxListActive).toBeGreaterThan(1);
      expect(maxMkdirActive).toBeGreaterThan(1);
      const treeIdx = mkdirOrder.indexOf(join(dstRoot, "tree"));
      expect(treeIdx).toBeGreaterThanOrEqual(0);
      for (let i = 0; i < 6; i++) {
        expect(mkdirOrder.indexOf(join(dstRoot, "tree", `dir-${i}`))).toBeGreaterThan(treeIdx);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe("Large-file parallel SFTP byte-range transfers", () => {
  test(
    "uploads and downloads a 20 MiB file across multiple SFTP channels with byte-for-byte integrity",
    async () => {
      const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-sftp-ranges-")));
      const localSrc = join(root, "local-src");
      const localDst = join(root, "local-dst");
      const remoteDir = join(root, "remote");
      await Promise.all([
        fs.mkdir(localSrc, { recursive: true }),
        fs.mkdir(localDst, { recursive: true }),
        fs.mkdir(remoteDir, { recursive: true }),
      ]);

      const size = 20 * 1024 * 1024;
      const srcPath = join(localSrc, "big.bin");
      await fs.writeFile(srcPath, randomBytes(size));
      const expectedHash = await sha256File(srcPath);

      const server = await startLocalSftpServer(remoteDir, "OpenSSH_9.6");
      const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
      let resolveTerminal!: (s: TransferJobSnapshot) => void;
      const waitTerminal = (): Promise<TransferJobSnapshot> =>
        new Promise((resolve) => {
          resolveTerminal = resolve;
        });
      const queue = new TransferQueue(
        sessions,
        {
          onUpdate: () => {},
          onConflict: (p) => queue.resolveConflict(p.jobId, "replace", true),
          record: (s) => resolveTerminal(s),
        },
        7,
        makeEndpoint,
        () => ({ verification: "metadata" }),
      );

      try {
        const profile: ConnectProfile = {
          protocol: "sftp",
          host: "127.0.0.1",
          port: server.port,
          username: "crane",
          auth: { method: "password", password: "secret" },
          concurrency: 4,
        };
        const { sessionId } = await sessions.connect(profile);

        const upWait = waitTerminal();
        queue.enqueue({
          from: { kind: "local" },
          to: { kind: "sftp", sessionId },
          sourceBase: localSrc,
          destDir: remoteDir,
          names: ["big.bin"],
        });
        const up = await upWait;
        expect(up.state).toBe("completed");
        expect(await sha256File(join(remoteDir, "big.bin"))).toBe(expectedHash);
        // 1 browse channel + >= 2 transfer channels opened for parallel ranges.
        expect(server.channelCount()).toBeGreaterThanOrEqual(3);
        expect((await fs.readdir(remoteDir)).filter((n) => n.endsWith(".crane-part"))).toEqual([]);

        const downWait = waitTerminal();
        queue.enqueue({
          from: { kind: "sftp", sessionId },
          to: { kind: "local" },
          sourceBase: remoteDir,
          destDir: localDst,
          names: ["big.bin"],
        });
        const down = await downWait;
        expect(down.state).toBe("completed");
        expect(await sha256File(join(localDst, "big.bin"))).toBe(expectedHash);
        expect((await fs.readdir(localDst)).filter((n) => n.endsWith(".crane-part"))).toEqual([]);
      } finally {
        sessions.disconnectAll();
        await server.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 20_000 },
  );

  test(
    "pausing and resuming a 20 MiB parallel-range SFTP upload preserves integrity",
    async () => {
      const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-sftp-range-pause-")));
      const localSrc = join(root, "local-src");
      const remoteDir = join(root, "remote");
      await Promise.all([fs.mkdir(localSrc, { recursive: true }), fs.mkdir(remoteDir, { recursive: true })]);

      const size = 20 * 1024 * 1024;
      const srcPath = join(localSrc, "big.bin");
      await fs.writeFile(srcPath, randomBytes(size));
      const expectedHash = await sha256File(srcPath);

      const server = await startLocalSftpServer(remoteDir, "CustomSFTP_1.0");
      const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
      let resolveTerminal!: (s: TransferJobSnapshot) => void;
      const terminal = new Promise<TransferJobSnapshot>((resolve) => {
        resolveTerminal = resolve;
      });
      let pausedOnce = false;
      let jobId = "";
      const queue = new TransferQueue(
        sessions,
        {
          onUpdate: (s) => {
            if (!pausedOnce && s.state === "running" && s.doneBytes >= 2 * 1024 * 1024) {
              pausedOnce = true;
              queue.pause(jobId);
              setTimeout(() => queue.resume(jobId), 30);
            }
          },
          onConflict: (p) => queue.resolveConflict(p.jobId, "replace", true),
          record: (s) => resolveTerminal(s),
        },
        7,
        makeEndpoint,
        () => ({ verification: "metadata" }),
      );

      try {
        const profile: ConnectProfile = {
          protocol: "sftp",
          host: "127.0.0.1",
          port: server.port,
          username: "crane",
          auth: { method: "password", password: "secret" },
          concurrency: 4,
        };
        const { sessionId } = await sessions.connect(profile);

        jobId = queue.enqueue({
          from: { kind: "local" },
          to: { kind: "sftp", sessionId },
          sourceBase: localSrc,
          destDir: remoteDir,
          names: ["big.bin"],
        });
        const result = await terminal;
        expect(result.state).toBe("completed");
        expect(await sha256File(join(remoteDir, "big.bin"))).toBe(expectedHash);
      } finally {
        sessions.disconnectAll();
        await server.close();
        await fs.rm(root, { recursive: true, force: true });
      }
    },
    { timeout: 20_000 },
  );
});
