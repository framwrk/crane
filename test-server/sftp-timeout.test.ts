import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { FolderSizes } from "../src/main/services/folder-size.service";
import { PassThrough } from "node:stream";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import type { SFTPWrapper } from "ssh2";
import { ScpConnection } from "../src/main/services/scp/scp-client";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { startFtpServer } from "./stand-ins/ftp-server";
import { sumScp } from "../src/main/services/scp/scp-files";
import { tmpdir } from "node:os";

function hangingSftp(): SFTPWrapper & { ended: boolean; streams: PassThrough[] } {
  const streams: PassThrough[] = [];
  const fake = Object.assign(new EventEmitter(), {
    ended: false,
    streams,
    end() {
      this.ended = true;
    },
    readdir: () => {},
    lstat: () => {},
    stat: () => {},
    realpath: () => {},
    mkdir: () => {},
    rename: () => {},
    rmdir: () => {},
    unlink: () => {},
    chmod: () => {},
    createReadStream: () => {
      const stream = new PassThrough();
      streams.push(stream);
      return stream;
    },
  });
  return fake as unknown as SFTPWrapper & { ended: boolean; streams: PassThrough[] };
}

function makeMockSessions(sftp: SFTPWrapper, onInvalidate?: (sessionId: string, ch?: SFTPWrapper) => void): SessionManager {
  return {
    protocol: () => "sftp",
    ensureBrowseChannel: async () => sftp,
    invalidateBrowseChannel: (sessionId: string, ch?: SFTPWrapper) => onInvalidate?.(sessionId, ch),
  } as unknown as SessionManager;
}

describe("Q15: Time-bounded SFTP browse, FTP browse, folder sizing, and SCP exec", () => {
  test("hanging SFTP list rejects with ETIMEDOUT and invalidates the browse channel", async () => {
    const sftp = hangingSftp();
    let invalidated = 0;
    const service = new RemoteFiles(
      makeMockSessions(sftp, () => {
        invalidated++;
      }),
      { timeoutMs: 40 },
    );

    const err = await service.list("s1", "/").catch((e) => e as NodeJS.ErrnoException);
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(invalidated).toBe(1);
  });

  test("hanging SFTP stat, mkdir, rename, remove, chmod, and readBytes reject with ETIMEDOUT", async () => {
    const ops: Array<[string, (svc: RemoteFiles) => Promise<unknown>]> = [
      ["stat", (svc) => svc.stat("s1", "/a")],
      ["mkdir", (svc) => svc.mkdir("s1", "/dir")],
      ["rename", (svc) => svc.rename("s1", "/a", "/b")],
      ["remove", (svc) => svc.remove("s1", "/a")],
      ["chmod", (svc) => svc.chmod("s1", "/a", 0o644)],
      ["readBytes", (svc) => svc.readBytes("s1", "/a", 1024)],
    ];

    for (const [name, run] of ops) {
      const sftp = hangingSftp();
      let invalidated = 0;
      const service = new RemoteFiles(
        makeMockSessions(sftp, () => {
          invalidated++;
        }),
        { timeoutMs: 30 },
      );

      const err = await run(service).catch((e) => e as NodeJS.ErrnoException);
      expect(err, `${name} should reject with Error`).toBeInstanceOf(Error);
      expect((err as NodeJS.ErrnoException).code, `${name} should reject with ETIMEDOUT`).toBe("ETIMEDOUT");
      expect(invalidated, `${name} should invalidate browse channel`).toBe(1);
      if (name === "readBytes") {
        expect(sftp.streams[0]?.destroyed).toBe(true);
      }
    }
  });

  test("SessionManager.invalidateBrowseChannel ends stale channel and ensureBrowseChannel reopens a fresh one", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const first = hangingSftp();
    const second = hangingSftp();
    let opens = 0;
    const session = {
      id: "s1",
      generation: 1,
      status: "connected",
      closing: false,
      profile: { protocol: "sftp", concurrency: 1 },
      sftp: first,
      client: {
        sftp(cb: (err: Error | null, ch: SFTPWrapper) => void) {
          opens++;
          cb(null, second);
        },
      },
    };
    (manager as unknown as { sessions: Map<string, unknown> }).sessions.set("s1", session);

    manager.invalidateBrowseChannel("s1", first);
    expect(first.ended).toBe(true);

    const reopened = await manager.ensureBrowseChannel("s1");
    expect(reopened).toBe(second);
    expect(opens).toBe(1);
  });

  test("hanging FTP browse rejects with ETIMEDOUT and closes the FTP client", async () => {
    let closed = false;
    const ftp = {
      closed: false,
      list: () => new Promise(() => {}),
      close: () => {
        closed = true;
        ftp.closed = true;
      },
    };
    const sessions = {
      protocol: () => "ftp",
      browseFtpClient: () => ftp,
    } as unknown as SessionManager;
    const service = new RemoteFiles(sessions, { timeoutMs: 40 });

    const err = await service.list("s1", "/").catch((e) => e as NodeJS.ErrnoException);
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(closed).toBe(true);
  });

  test("an FTP folder delete outlasts the timeout as long as each step answers, and browsing gets a turn", async () => {
    const home = await fs.mkdtemp(join(tmpdir(), "crane-ftp-delete-"));
    const server = await startFtpServer(home, (command) => (command.startsWith("DELE") ? 30 : 0));
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    try {
      await fs.mkdir(join(home, "big/sub"), { recursive: true });
      for (let i = 0; i < 20; i++) await fs.writeFile(join(home, i % 2 ? "big" : "big/sub", `file-${i}`), "x");
      const { sessionId } = await manager.connect({
        protocol: "ftp",
        host: "127.0.0.1",
        port: server.port,
        username: "crane",
        auth: { method: "password", password: "secret" },
      });
      const service = new RemoteFiles(manager, { timeoutMs: 300 });
      const order: string[] = [];
      const removing = service.remove(sessionId, "/big").then(() => order.push("deleted"));
      await service.stat(sessionId, "/big");
      await service.list(sessionId, "/").then(() => order.push("listed"));
      await removing;
      expect(order).toEqual(["listed", "deleted"]);
      expect(await fs.readdir(home)).toEqual([]);
      expect(server.commands.filter((command) => command.startsWith("DELE"))).toHaveLength(20);
    } finally {
      manager.disconnectAll();
      await server.close();
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  test("hanging SFTP folder sizing rejects with ETIMEDOUT and releases the transfer channel as broken", async () => {
    const sftp = hangingSftp();
    let releasedBroken: boolean | undefined;
    const sessions = {
      protocol: () => "sftp",
      acquireTransferChannel: async () => ({
        sftp,
        release: (broken = false) => {
          releasedBroken = broken;
        },
      }),
    } as unknown as SessionManager;

    const sizes = new FolderSizes(new RemoteFiles(sessions, { timeoutMs: 40 }));
    const err = await sizes.get({ kind: "sftp", sessionId: "s1" }, "/tree").catch((e) => e as NodeJS.ErrnoException);
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(releasedBroken).toBe(true);
  });

  test("hanging FTP folder sizing rejects with ETIMEDOUT, closes client, and releases as broken", async () => {
    let closed = false;
    let releasedBroken: boolean | undefined;
    const ftp = {
      closed: false,
      list: () => new Promise(() => {}),
      close: () => {
        closed = true;
        ftp.closed = true;
      },
    };
    const sessions = {
      protocol: () => "ftp",
      acquireFtpClient: async () => ({
        client: ftp,
        release: (broken = false) => {
          releasedBroken = broken;
        },
      }),
    } as unknown as SessionManager;

    const sizes = new FolderSizes(new RemoteFiles(sessions, { timeoutMs: 40 }));
    const err = await sizes.get({ kind: "sftp", sessionId: "s1" }, "/tree").catch((e) => e as NodeJS.ErrnoException);
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(closed).toBe(true);
    expect(releasedBroken).toBe(true);
  });

  test("hanging SCP exec rejects with ETIMEDOUT and closes the channel", async () => {
    let channelClosed = false;
    const fakeChannel = new PassThrough() as PassThrough & { stderr: PassThrough; close: () => void };
    fakeChannel.stderr = new PassThrough();
    fakeChannel.end = (() => fakeChannel) as typeof fakeChannel.end;
    fakeChannel.close = () => {
      channelClosed = true;
      fakeChannel.emit("close");
    };
    const fakeClient = {
      exec(_cmd: string, cb: (err: Error | null, stream: unknown) => void) {
        cb(null, fakeChannel);
      },
    };
    const conn = Object.create(ScpConnection.prototype) as ScpConnection;
    Object.assign(conn as unknown as Record<string, unknown>, {
      client: fakeClient,
      limit: 2,
      dialect: "gnu",
      home: "/home/crane",
      closed: false,
      active: 0,
      waiters: [],
    });

    const err = await sumScp(conn, "/tree", 40).catch((e) => e as NodeJS.ErrnoException);
    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(channelClosed).toBe(true);
  });
});
