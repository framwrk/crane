import { Server as SshServer, utils } from "ssh2";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { test } from "bun:test";
import { tmpdir } from "node:os";

const { STATUS_CODE } = utils.sftp;

const HOST_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

interface StallingSftpServerOptions {
  /** Stop acknowledging SFTP writes once this many bytes have been written to a staging file. */
  stallAfterBytes: number;
  /**
   * When true, once the threshold is reached, kill all active SFTP channels
   * (simulating killed sftp-server sessions while the SSH transport stays open)
   * and stall subsequent SFTP OPEN requests.
   */
  killSftpSessionsOnStall?: boolean;
}

interface StallingSftpServer {
  port: number;
  stalled: Promise<void>;
  recover: () => void;
  writeAttempts: () => number;
  openAttempts: () => number;
  close: () => Promise<void>;
}

/**
 * In-process SFTP server fixture backed by a temporary directory.
 *
 * Accepts a real ssh2 SFTP session and acknowledges writes until
 * `stallAfterBytes` is reached, then stalls/kills the SFTP session mid-upload
 * so the transfer drops to 0 B/s.
 */
async function startStallingSftpServer(root: string, options: StallingSftpServerOptions): Promise<StallingSftpServer> {
  let stalled = false;
  let recovered = false;
  let markStalled!: () => void;
  const stalledPromise = new Promise<void>((resolve) => {
    markStalled = resolve;
  });

  let writeAttempts = 0;
  let openAttempts = 0;
  const activeSftpStreams = new Set<{ end: () => void }>();
  const allOpenHandles = new Set<fs.FileHandle>();
  const sockets = new Set<{ destroy: () => void }>();

  const closeHandle = async (fd: fs.FileHandle): Promise<void> => {
    if (!allOpenHandles.delete(fd)) return;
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

  const server = new SshServer({ hostKeys: [HOST_KEY] }, (client) => {
    const raw = client as unknown as { _sock?: { destroy: () => void } };
    if (raw._sock) sockets.add(raw._sock);
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.username === "crane" && ctx.password === "secret") ctx.accept();
      else ctx.reject(["password"]);
    });

    client.on("ready", () => {
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        session.on("sftp", (acceptSftp) => {
          const sftp = acceptSftp();
          const tracked = sftp as unknown as { end: () => void };
          activeSftpStreams.add(tracked);

          let nextHandleId = 1;
          const openFiles = new Map<string, { fd: fs.FileHandle; path: string; written: number }>();
          const openDirs = new Map<
            string,
            { entries: { filename: string; longname: string; attrs: ReturnType<typeof statAttrs> }[]; read: boolean }
          >();

          sftp.on("close", () => {
            activeSftpStreams.delete(tracked);
            for (const entry of openFiles.values()) void closeHandle(entry.fd);
            openFiles.clear();
            openDirs.clear();
          });

          const keyOf = (handle: Buffer): string => handle.toString("hex");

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
            const local = toLocal(reqPath);
            void (follow ? fs.stat(local) : fs.lstat(local)).then(
              (st) => sftp.attrs(reqid, statAttrs(st)),
              (err: NodeJS.ErrnoException) => {
                sftp.status(reqid, err.code === "ENOENT" ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
              },
            );
          };
          sftp.on("LSTAT", (reqid, reqPath) => handleStat(reqid, reqPath, false));
          sftp.on("STAT", (reqid, reqPath) => handleStat(reqid, reqPath, true));

          sftp.on("MKDIR", (reqid, reqPath) => {
            void fs.mkdir(toLocal(reqPath), { recursive: true }).then(
              () => sftp.status(reqid, STATUS_CODE.OK),
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });

          sftp.on("OPENDIR", (reqid, reqPath) => {
            const local = toLocal(reqPath);
            void fs.readdir(local).then(
              async (names) => {
                const entries = await Promise.all(
                  names.map(async (filename) => {
                    const st = await fs.lstat(join(local, filename));
                    return { filename, longname: filename, attrs: statAttrs(st) };
                  }),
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
            openAttempts++;
            if (stalled && !recovered && options.killSftpSessionsOnStall) {
              // Simulate a wedged/stalled SFTP session after the kill: never reply to OPEN.
              return;
            }
            const local = toLocal(filename);
            const flagStr = utils.sftp.flagsToString(flags) ?? "w";
            void fs.open(local, flagStr).then(
              (fd) => {
                allOpenHandles.add(fd);
                const handle = Buffer.alloc(4);
                handle.writeUInt32BE(nextHandleId++, 0);
                openFiles.set(keyOf(handle), { fd, path: local, written: 0 });
                sftp.handle(reqid, handle);
              },
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });

          sftp.on("WRITE", (reqid, handle, offset, data) => {
            writeAttempts++;
            const entry = openFiles.get(keyOf(handle));
            if (!entry) {
              sftp.status(reqid, STATUS_CODE.FAILURE);
              return;
            }
            if (stalled && !recovered) {
              // Deliberately drop/ignore WRITE responses to reproduce a stalled SFTP transfer.
              return;
            }
            if (!recovered && entry.written >= options.stallAfterBytes) {
              stalled = true;
              markStalled();
              if (options.killSftpSessionsOnStall) {
                for (const stream of [...activeSftpStreams]) stream.end();
              }
              return;
            }
            void entry.fd.write(data, 0, data.length, offset).then(
              () => {
                entry.written += data.length;
                sftp.status(reqid, STATUS_CODE.OK);
              },
              () => sftp.status(reqid, STATUS_CODE.FAILURE),
            );
          });

          sftp.on("FSETSTAT", (reqid) => {
            sftp.status(reqid, STATUS_CODE.OK);
          });

          sftp.on("CLOSE", (reqid, handle) => {
            const key = keyOf(handle);
            if (openDirs.has(key)) {
              openDirs.delete(key);
              sftp.status(reqid, STATUS_CODE.OK);
              return;
            }
            const entry = openFiles.get(key);
            if (!entry) {
              sftp.status(reqid, STATUS_CODE.OK);
              return;
            }
            openFiles.delete(key);
            void closeHandle(entry.fd).then(() => sftp.status(reqid, STATUS_CODE.OK));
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

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    stalled: stalledPromise,
    recover: () => {
      recovered = true;
    },
    writeAttempts: () => writeAttempts,
    openAttempts: () => openAttempts,
    close: async () => {
      for (const stream of [...activeSftpStreams]) stream.end();
      for (const sock of [...sockets]) sock.destroy();
      await Promise.all([...allOpenHandles].map((fd) => closeHandle(fd)));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  "a stalled SFTP upload is marked failed instead of staying running at 0 B/s across repeated stall retries",
  async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-sftp-stall-")));
    const localDir = join(root, "local");
    const remoteDir = join(root, "remote");
    await fs.mkdir(localDir, { recursive: true });
    await fs.mkdir(remoteDir, { recursive: true });

    // 16 MiB upload (at CHUNK_THRESHOLD so progress checkpoints at ~20%);
    // fixture stalls after ~20% is acknowledged.
    const fileSize = 16 * 1024 * 1024;
    const stallAfterBytes = Math.floor(fileSize * 0.2);
    await fs.writeFile(join(localDir, "upload.bin"), Buffer.alloc(fileSize, 0x5a));

    const server = await startStallingSftpServer(remoteDir, { stallAfterBytes });
    const sessions = new SessionManager({
      verifyHostKey: async () => true,
      onStatus: (event) => queue.handleSessionStatus(event),
    });

    let latest: TransferJobSnapshot | undefined;
    let resolveTerminal!: (snapshot: TransferJobSnapshot) => void;
    const terminal = new Promise<TransferJobSnapshot>((resolve) => {
      resolveTerminal = resolve;
    });

    // Use a scaled stallTimeoutMs (500ms) while keeping default maxChannelRetries (5).
    // With default STALL_TIMEOUT_MS=60s and MAX_CHANNEL_RETRIES=5, a stalled upload
    // stays "running" at 20% and 0 B/s for 6 * 60s + 7.75s (> 6 minutes) before failing.
    const stallTimeoutMs = 500;
    const queue = new TransferQueue(
      sessions,
      {
        onUpdate: (snapshot) => {
          latest = snapshot;
        },
        onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
        record: (snapshot) => resolveTerminal(snapshot),
      },
      1,
      makeEndpoint,
      () => ({ verification: "metadata", stallTimeoutMs }),
    );

    let jobId = "";
    try {
      const profile: ConnectProfile = {
        protocol: "sftp",
        host: "127.0.0.1",
        port: server.port,
        username: "crane",
        auth: { method: "password", password: "secret" },
        concurrency: 1,
      };
      const { sessionId } = await sessions.connect(profile);
      jobId = queue.enqueue({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId },
        sourceBase: localDir,
        destDir: remoteDir,
        names: ["upload.bin"],
      });

      await server.stalled;

      // Wait 3.5s (7x stallTimeoutMs, and past the 3s live-rate window so speed drops to 0 B/s).
      // A stalled transfer must fail promptly once the stall timeout elapses rather
      // than looping in "running" at 0 B/s across 5 channel retries.
      const deadlineMs = 3_500;
      const outcome = await Promise.race([
        terminal.then((snapshot) => ({ kind: "settled" as const, snapshot })),
        new Promise<{ kind: "still-running" }>((resolve) => setTimeout(() => resolve({ kind: "still-running" }), deadlineMs)),
      ]);

      const pct = latest && latest.totalBytes > 0 ? Math.round((latest.doneBytes / latest.totalBytes) * 100) : 0;
      assert.equal(
        outcome.kind,
        "settled",
        `Expected stalled SFTP upload to fail within ${deadlineMs}ms of stalling, ` +
          `but it stayed in state="${latest?.state}" at ${pct}% (${latest?.doneBytes}/${latest?.totalBytes} bytes, ` +
          `${latest?.bytesPerSec ?? 0} B/s)`,
      );
      assert.equal(outcome.snapshot.state, "failed");
      assert(outcome.snapshot.errors.length > 0, "Expected at least one failure error on the stalled transfer");
      assert.match(outcome.snapshot.errors[0].message, /stalled|timed? ?out/i);
    } finally {
      if (jobId) queue.cancel(jobId);
      sessions.disconnectAll();
      await server.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  { timeout: 15_000 },
);

test(
  "killing SFTP sessions mid-upload marks the stalled transfer failed instead of hanging in running state",
  async () => {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-sftp-kill-")));
    const localDir = join(root, "local");
    const remoteDir = join(root, "remote");
    await fs.mkdir(localDir, { recursive: true });
    await fs.mkdir(remoteDir, { recursive: true });

    const fileSize = 16 * 1024 * 1024;
    const stallAfterBytes = Math.floor(fileSize * 0.2);
    await fs.writeFile(join(localDir, "upload.bin"), Buffer.alloc(fileSize, 0x3c));

    const server = await startStallingSftpServer(remoteDir, {
      stallAfterBytes,
      killSftpSessionsOnStall: true,
    });
    const sessions = new SessionManager({
      verifyHostKey: async () => true,
      onStatus: (event) => queue.handleSessionStatus(event),
    });

    let latest: TransferJobSnapshot | undefined;
    let resolveTerminal!: (snapshot: TransferJobSnapshot) => void;
    const terminal = new Promise<TransferJobSnapshot>((resolve) => {
      resolveTerminal = resolve;
    });

    const stallTimeoutMs = 500;
    const queue = new TransferQueue(
      sessions,
      {
        onUpdate: (snapshot) => {
          latest = snapshot;
        },
        onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
        record: (snapshot) => resolveTerminal(snapshot),
      },
      1,
      makeEndpoint,
      () => ({ verification: "metadata", stallTimeoutMs }),
    );

    let jobId = "";
    try {
      const profile: ConnectProfile = {
        protocol: "sftp",
        host: "127.0.0.1",
        port: server.port,
        username: "crane",
        auth: { method: "password", password: "secret" },
        concurrency: 1,
      };
      const { sessionId } = await sessions.connect(profile);
      jobId = queue.enqueue({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId },
        sourceBase: localDir,
        destDir: remoteDir,
        names: ["upload.bin"],
      });

      await server.stalled;

      // After killing the active SFTP channels mid-upload and stalling subsequent OPENs,
      // the transfer should fail promptly rather than leaking channel leases and staying
      // "running" at ~20% and 0 B/s.
      const deadlineMs = 3_500;
      const outcome = await Promise.race([
        terminal.then((snapshot) => ({ kind: "settled" as const, snapshot })),
        new Promise<{ kind: "still-running" }>((resolve) => setTimeout(() => resolve({ kind: "still-running" }), deadlineMs)),
      ]);

      const pct = latest && latest.totalBytes > 0 ? Math.round((latest.doneBytes / latest.totalBytes) * 100) : 0;
      assert.equal(
        outcome.kind,
        "settled",
        `Expected upload after SFTP session kill to fail within ${deadlineMs}ms, ` +
          `but it stayed in state="${latest?.state}" at ${pct}% (${latest?.doneBytes}/${latest?.totalBytes} bytes, ` +
          `${latest?.bytesPerSec ?? 0} B/s, openAttempts=${server.openAttempts()})`,
      );
      assert.equal(outcome.snapshot.state, "failed");
      assert(outcome.snapshot.errors.length > 0, "Expected at least one failure error after SFTP session kill");

      // The failed transfer is retryable: once the server recovers, queue.retry() completes it.
      server.recover();
      const retried = new Promise<TransferJobSnapshot>((resolve) => {
        resolveTerminal = resolve;
      });
      queue.retry(jobId);
      const retryOutcome = await Promise.race([
        retried.then((snapshot) => ({ kind: "settled" as const, snapshot })),
        new Promise<{ kind: "timed-out" }>((resolve) => setTimeout(() => resolve({ kind: "timed-out" }), 10_000)),
      ]);
      assert.equal(retryOutcome.kind, "settled", "Retried upload should settle once the SFTP server recovers");
      assert.equal(retryOutcome.snapshot.state, "completed");
      const uploaded = await fs.stat(join(remoteDir, "upload.bin"));
      assert.equal(uploaded.size, fileSize);
    } finally {
      if (jobId) queue.cancel(jobId);
      sessions.disconnectAll();
      await server.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  { timeout: 15_000 },
);
