import { Server as SshServer, utils } from "ssh2";
import { afterEach, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { generateKeyPairSync } from "node:crypto";

const HOST_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

interface FakeSshOptions {
  failRealpath?: boolean;
  onRealpath?: (reply: (ok: boolean) => void) => void;
  onAuth?: (attempt: number, accept: () => void) => void;
}

interface FakeSshHandle {
  port: number;
  openClients: () => number;
  dropAll: () => void;
  close: () => Promise<void>;
}

const servers: FakeSshHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.close();
  }
});

async function startFakeSftpServer(options: FakeSshOptions = {}): Promise<FakeSshHandle> {
  const activeClients = new Set<{ end: () => void }>();
  let authAttempt = 0;

  const server = new SshServer({ hostKeys: [HOST_KEY] }, (client) => {
    activeClients.add(client);
    client.on("close", () => activeClients.delete(client));
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") {
        ctx.reject(["password"]);
        return;
      }
      authAttempt++;
      if (options.onAuth) {
        options.onAuth(authAttempt, () => ctx.accept());
      } else {
        ctx.accept();
      }
    });
    client.on("ready", () => {
      client.on("session", (acceptSession) => {
        const session = acceptSession();
        session.on("sftp", (acceptSftp) => {
          const sftp = acceptSftp();
          sftp.on("REALPATH", (reqId) => {
            if (options.onRealpath) {
              options.onRealpath((ok) => {
                if (ok) {
                  sftp.name(reqId, [{ filename: "/home/crane", longname: "/home/crane", attrs: {} as never }]);
                } else {
                  sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
                }
              });
              return;
            }
            if (options.failRealpath) {
              sftp.status(reqId, utils.sftp.STATUS_CODE.FAILURE);
            } else {
              sftp.name(reqId, [{ filename: "/home/crane", longname: "/home/crane", attrs: {} as never }]);
            }
          });
        });
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const handle: FakeSshHandle = {
    port: (server.address() as AddressInfo).port,
    openClients: () => activeClients.size,
    dropAll: () => {
      for (const client of activeClients) client.end();
    },
    close: async () => {
      for (const client of activeClients) client.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  servers.push(handle);
  return handle;
}

const sftpProfile = (port: number, remotePath?: string): ConnectProfile => ({
  protocol: "sftp",
  host: "127.0.0.1",
  port,
  username: "crane",
  auth: { method: "password", password: "secret" },
  ...(remotePath ? { remotePath } : {}),
});

describe("Q6: SessionManager post-dial failure and disconnect race cleanup", () => {
  test("failed resolveInitialPath cleans up session and closes SSH sockets across repeated attempts", async () => {
    const srv = await startFakeSftpServer({ failRealpath: true });
    const manager = new SessionManager({
      verifyHostKey: async () => true,
      onStatus: () => {},
    });

    for (let i = 0; i < 3; i++) {
      await expect(manager.connect(sftpProfile(srv.port, "/nonexistent"))).rejects.toThrow();
    }

    expect(manager.sessionCount()).toBe(0);
    await waitFor(() => srv.openClients() === 0);
    expect(srv.openClients()).toBe(0);
  });

  test("disconnect during tryReconnect handshake does not resurrect session or leak socket", async () => {
    let releaseSecondAuth: (() => void) | null = null;
    const srv = await startFakeSftpServer({
      onAuth: (attempt, accept) => {
        if (attempt === 1) {
          accept();
        } else {
          releaseSecondAuth = accept;
        }
      },
    });

    const statuses: string[] = [];
    const manager = new SessionManager(
      {
        verifyHostKey: async () => true,
        onStatus: (event) => statuses.push(event.status),
      },
      () => ({ autoReconnect: false }),
    );

    const { sessionId } = await manager.connect(sftpProfile(srv.port));
    expect(manager.sessionCount()).toBe(1);

    // Drop the initial connection so status becomes disconnected.
    srv.dropAll();
    await waitFor(() => manager.status(sessionId) === "disconnected");

    // Start a manual reconnect; server pauses during the second handshake.
    manager.reconnectNow(sessionId);
    await waitFor(() => releaseSecondAuth !== null);

    // Disconnect while the reconnect handshake is still in flight.
    manager.disconnect(sessionId);
    const statusCountAfterDisconnect = statuses.length;
    expect(manager.sessionCount()).toBe(0);

    // Release the paused handshake on the server.
    releaseSecondAuth!();
    await delay(150);

    expect(manager.sessionCount()).toBe(0);
    expect(statuses.slice(statusCountAfterDisconnect)).not.toContain("connected");
    await waitFor(() => srv.openClients() === 0);
    expect(srv.openClients()).toBe(0);
  });

  test("disconnect during resolveInitialPath rejects cleanly and leaves no open sockets", async () => {
    let releaseRealpath: ((ok: boolean) => void) | null = null;
    const srv = await startFakeSftpServer({
      onRealpath: (reply) => {
        releaseRealpath = reply;
      },
    });

    const manager = new SessionManager({
      verifyHostKey: async () => true,
      onStatus: () => {},
    });

    const connecting = manager.connect(sftpProfile(srv.port));
    await waitFor(() => releaseRealpath !== null);

    manager.disconnectAll();
    releaseRealpath!(true);

    await expect(connecting).rejects.toThrow("Connection cancelled");
    expect(manager.sessionCount()).toBe(0);
    await waitFor(() => srv.openClients() === 0);
    expect(srv.openClients()).toBe(0);
  });
});
