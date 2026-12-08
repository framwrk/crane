import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { ScpConnection } from "../src/main/services/scp/scp-client";
import { ScpEndpoint } from "../src/main/services/scp/scp-endpoint";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("an aborted FTP rename does not issue RNFR or RNTO after a delayed lease", async () => {
  const calls: string[] = [];
  const lease = deferred<{ client: unknown; release: () => void }>();
  const client = Object.assign(new EventEmitter(), {
    protectWhitespace: async (path: string) => path,
    send: async (command: string) => {
      calls.push(command);
      return { code: 200, message: "ok" };
    },
  });
  const sessions = {
    protocol: () => "ftp",
    acquireFtpClient: () => lease.promise,
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(sessions, { kind: "sftp", sessionId: "ftp-1" });
  const controller = new AbortController();

  const pending = endpoint.renameReplacing("/remote/.crane-part", "/remote/notes.txt", {
    signal: controller.signal,
  });
  controller.abort();
  lease.resolve({ client, release: () => {} });

  await expect(pending).rejects.toThrow();
  expect(calls).toEqual([]);
});

test("an aborted SFTP rename does not issue a rename after a queued lease resolves", async () => {
  let renameCalls = 0;
  const lease = deferred<{ sftp: unknown; release: () => void }>();
  const sessions = {
    protocol: () => "sftp",
    acquireTransferChannel: () => lease.promise,
  } as unknown as SessionManager;
  const endpoint = makeEndpoint(sessions, { kind: "sftp", sessionId: "sftp-1" });
  const controller = new AbortController();

  const pending = endpoint.renameReplacing("/remote/.crane-part", "/remote/notes.txt", {
    signal: controller.signal,
  });
  controller.abort();
  lease.resolve({
    sftp: {
      ext_openssh_rename: () => {
        renameCalls += 1;
      },
      rename: () => {
        renameCalls += 1;
      },
    },
    release: () => {},
  });

  await expect(pending).rejects.toThrow();
  expect(renameCalls).toBe(0);
});

test("an aborted SCP rename is not sent after the exec channel opens", async () => {
  const writes: string[] = [];
  const channel = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    write: (data: string): boolean => {
      writes.push(data);
      return true;
    },
    end: (data?: string): void => {
      if (data) writes.push(data);
      channel.emit("close");
    },
    close: (): void => {
      channel.emit("close");
    },
  });
  let accept: ((err: Error | null, stream: EventEmitter) => void) | null = null;
  const client = {
    exec: (_command: string, callback: (err: Error | null, stream: EventEmitter) => void): void => {
      accept = callback;
    },
  };
  const connection = Object.create(ScpConnection.prototype) as ScpConnection;
  Object.assign(connection, {
    client,
    limit: 4,
    home: "/",
    dialect: "gnu",
    active: 0,
    waiters: [],
    closed: false,
  });
  const endpoint = new ScpEndpoint({ scpConnection: () => connection } as unknown as SessionManager, "scp-1");
  const controller = new AbortController();

  const pending = endpoint.renameReplacing("/remote/.crane-part", "/remote/notes.txt", {
    signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  accept!(null, channel);

  await expect(pending).rejects.toThrow();
  expect(writes).toEqual([]);
});
