import { HostKeyPrompter, type PromptWindow } from "../src/main/services/sftp/host-key-prompt";
import { afterEach, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import type { HostKeyPrompt } from "../src/shared/sftp/sftp.types";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { Server as SshServer } from "ssh2";
import { generateKeyPairSync } from "node:crypto";

const HOST_KEY = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
}).privateKey;

class FakeWebContents extends EventEmitter {
  destroyed = false;
  sent: Array<{ channel: string; payload: unknown }> = [];
  failSend = false;

  isDestroyed(): boolean {
    return this.destroyed;
  }

  send(channel: string, payload: unknown): void {
    if (this.failSend) throw new Error("Object has been destroyed");
    this.sent.push({ channel, payload });
  }
}

class FakeWindow extends EventEmitter implements PromptWindow {
  destroyed = false;
  webContents = new FakeWebContents();

  isDestroyed(): boolean {
    return this.destroyed;
  }

  close(): void {
    this.destroyed = true;
    this.webContents.destroyed = true;
    this.emit("closed");
    this.webContents.emit("destroyed");
  }

  reload(): void {
    this.webContents.emit("did-start-navigation", {}, "file:///index.html", false, true);
  }
}

function makePrompt(requestId = "req-1"): HostKeyPrompt {
  return {
    requestId,
    host: "example.com",
    port: 22,
    keyType: "ssh-ed25519",
    fingerprint: "SHA256:test",
    status: "new",
  };
}

describe("Q9: HostKeyPrompter bounds and lifecycle cleanup", () => {
  const servers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (servers.length > 0) await servers.pop()!();
  });

  test("resolves false immediately when no window exists", async () => {
    const prompter = new HostKeyPrompter({
      getWindows: () => [],
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    const trusted = await prompter.prompt(makePrompt());
    expect(trusted).toBe(false);
    expect(prompter.pendingCount()).toBe(0);
  });

  test("resolves false and cleans up when the window is closed during a prompt", async () => {
    const win = new FakeWindow();
    const prompter = new HostKeyPrompter({
      getWindows: () => [win],
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    const pending = prompter.prompt(makePrompt("req-close"));
    expect(prompter.pendingCount()).toBe(1);
    expect(win.webContents.sent).toHaveLength(1);

    win.close();

    expect(await pending).toBe(false);
    expect(prompter.pendingCount()).toBe(0);
    expect(win.listenerCount("closed")).toBe(0);
    expect(win.webContents.listenerCount("destroyed")).toBe(0);
  });

  test("resolves false and cleans up when the window reloads during a prompt", async () => {
    const win = new FakeWindow();
    const prompter = new HostKeyPrompter({
      getWindows: () => [win],
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    const pending = prompter.prompt(makePrompt("req-reload"));
    expect(prompter.pendingCount()).toBe(1);

    win.reload();

    expect(await pending).toBe(false);
    expect(prompter.pendingCount()).toBe(0);
    expect(win.webContents.listenerCount("did-start-navigation")).toBe(0);
  });

  test("resolves false and logs when the prompt times out", async () => {
    const win = new FakeWindow();
    const logs: string[] = [];
    const prompter = new HostKeyPrompter({
      getWindows: () => [win],
      channel: "hostKey:verify",
      timeoutMs: 40,
      log: (msg) => logs.push(msg),
    });

    const trusted = await prompter.prompt(makePrompt("req-timeout"));
    expect(trusted).toBe(false);
    expect(prompter.pendingCount()).toBe(0);
    expect(logs.length).toBeGreaterThan(0);
    expect(win.listenerCount("closed")).toBe(0);
  });

  test("resolves with user decision and cleans up pendingPrompts and listeners", async () => {
    const win = new FakeWindow();
    const prompter = new HostKeyPrompter({
      getWindows: () => [win],
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    const pending = prompter.prompt(makePrompt("req-trust"));
    prompter.respond("req-trust", true);

    expect(await pending).toBe(true);
    expect(prompter.pendingCount()).toBe(0);
    expect(win.listenerCount("closed")).toBe(0);
  });

  test("closing one of two windows keeps prompt pending until all receiving windows close", async () => {
    const win1 = new FakeWindow();
    const win2 = new FakeWindow();
    const prompter = new HostKeyPrompter({
      getWindows: () => [win1, win2],
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    const pending = prompter.prompt(makePrompt("req-multi"));
    win1.close();
    expect(prompter.pendingCount()).toBe(1);

    win2.close();
    expect(await pending).toBe(false);
    expect(prompter.pendingCount()).toBe(0);
  });

  test("closing the window during an SSH connect fails the connection cleanly and a new window can reconnect", async () => {
    const activeClients = new Set<{ end: () => void }>();
    const server = new SshServer({ hostKeys: [HOST_KEY] }, (client) => {
      activeClients.add(client);
      client.on("close", () => activeClients.delete(client));
      client.on("error", () => {});
      client.on("authentication", (ctx) => {
        if (ctx.method === "password") ctx.accept();
        else ctx.reject(["password"]);
      });
      client.on("ready", () => {
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("sftp", (acceptSftp) => {
            const sftp = acceptSftp();
            sftp.on("REALPATH", (reqId) => {
              sftp.name(reqId, [{ filename: "/home/crane", longname: "/home/crane", attrs: {} as never }]);
            });
          });
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    servers.push(async () => {
      for (const c of activeClients) c.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    let currentWindow: FakeWindow | null = new FakeWindow();
    const prompter = new HostKeyPrompter({
      getWindows: () => (currentWindow ? [currentWindow] : []),
      channel: "hostKey:verify",
      timeoutMs: 5000,
    });

    let seq = 0;
    const manager = new SessionManager({
      verifyHostKey: (input) =>
        prompter.prompt({
          requestId: `req-${++seq}`,
          host: input.host,
          port: input.port,
          keyType: input.keyType,
          fingerprint: input.fingerprint,
          status: "new",
        }),
      onStatus: () => {},
    });

    const profile = {
      protocol: "sftp" as const,
      host: "127.0.0.1",
      port,
      username: "crane",
      auth: { method: "password" as const, password: "secret" },
    };

    // First connect: close the window as soon as the host-key prompt arrives.
    const firstConnect = manager.connect(profile);
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = (): void => {
        if (prompter.pendingCount() === 1) resolve();
        else if (Date.now() > deadline) reject(new Error("Host key prompt never arrived"));
        else setTimeout(poll, 10);
      };
      poll();
    });

    currentWindow.close();
    currentWindow = null;

    await expect(firstConnect).rejects.toThrow();
    expect(prompter.pendingCount()).toBe(0);
    expect(manager.sessionCount()).toBe(0);

    // Reopen a window and connect again: prompt arrives and trusting succeeds.
    currentWindow = new FakeWindow();
    const secondConnect = manager.connect(profile);
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3000;
      const poll = (): void => {
        if (currentWindow!.webContents.sent.length === 1) resolve();
        else if (Date.now() > deadline) reject(new Error("Second host key prompt never arrived"));
        else setTimeout(poll, 10);
      };
      poll();
    });

    const sentPrompt = currentWindow.webContents.sent[0].payload as HostKeyPrompt;
    prompter.respond(sentPrompt.requestId, true);

    const result = await secondConnect;
    expect(result.initialPath).toBe("/home/crane");
    expect(prompter.pendingCount()).toBe(0);
    manager.disconnect(result.sessionId);
  });
});
