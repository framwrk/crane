import { type AddressInfo, type Server, type Socket, createServer } from "node:net";
import { afterEach, expect, test } from "bun:test";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { SessionManager } from "../src/main/services/sftp/session-manager";

const profile = (port: number): ConnectProfile => ({
  protocol: "ftp",
  host: "127.0.0.1",
  port,
  username: "crane",
  auth: { method: "password", password: "secret" },
  remotePath: "/",
});

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

let server: Server | undefined;
let sockets: Socket[] = [];
let closedSockets = new WeakSet<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets = [];
  closedSockets = new WeakSet();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = undefined;
});

async function silentFtpServer(): Promise<number> {
  server = createServer((socket) => {
    sockets.push(socket);
    socket.resume();
    socket.once("end", () => closedSockets.add(socket));
    socket.once("close", () => closedSockets.add(socket));
    // Never send the greeting: the client stays inside its handshake.
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

test("disconnectAll cancels a delayed FTP handshake and closes its socket", async () => {
  const port = await silentFtpServer();
  const manager = new SessionManager({
    verifyHostKey: async () => true,
    onStatus: () => {},
  });

  const connecting = manager.connect(profile(port), "attempt-1");
  await waitFor(() => sockets.length === 1);

  manager.disconnectAll();

  const outcome = await Promise.race([
    connecting.then(
      () => "connected",
      (err: Error) => err,
    ),
    delay(2000).then(() => "timeout"),
  ]);

  expect(outcome).not.toBe("connected");
  expect(outcome).not.toBe("timeout");
  expect((outcome as Error).message).toContain("Connection cancelled");
  expect(manager.sessionCount()).toBe(0);
  await waitFor(() => sockets.every((socket) => closedSockets.has(socket)));
});

test("disconnectAll closes a bulk-disconnected FTP handshake without a connect attempt id", async () => {
  const port = await silentFtpServer();
  const statuses: string[] = [];
  const manager = new SessionManager({
    verifyHostKey: async () => true,
    onStatus: (event) => statuses.push(event.status),
  });

  const connecting = manager.connect(profile(port));
  await waitFor(() => sockets.length === 1);

  manager.disconnectAll();

  const outcome = await Promise.race([
    connecting.then(
      () => "connected",
      (err: Error) => err,
    ),
    delay(2000).then(() => "timeout"),
  ]);

  expect(outcome).not.toBe("connected");
  expect(outcome).not.toBe("timeout");
  expect(manager.sessionCount()).toBe(0);
  expect(statuses).toContain("disconnected");
  await waitFor(() => sockets.every((socket) => closedSockets.has(socket)));
});

test("a late dial after disconnect disposes quietly without a stray status", async () => {
  const statuses: string[] = [];
  const manager = new SessionManager({
    verifyHostKey: async () => true,
    onStatus: (event) => statuses.push(event.status),
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const internals = manager as unknown as {
    dial(session: unknown): Promise<void>;
    setStatus(session: unknown, status: "connected"): void;
  };
  internals.dial = async (session) => {
    await gate;
    internals.setStatus(session, "connected");
  };

  const connecting = manager.connect({
    protocol: "sftp",
    host: "127.0.0.1",
    port: 22,
    username: "crane",
    auth: { method: "password", password: "secret" },
    remotePath: "/",
  });
  await waitFor(() => manager.sessionCount() === 1);
  manager.disconnectAll();
  const afterDisconnect = statuses.length;
  release();

  await expect(connecting).rejects.toThrow("Connection cancelled");
  expect(statuses.slice(afterDisconnect)).not.toContain("connected");
  expect(statuses.slice(afterDisconnect)).not.toContain("reconnecting");
  expect(manager.sessionCount()).toBe(0);
});
