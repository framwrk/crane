import { AgentServices, registerAgentTools } from "../src/main/services/agent/agent-tools";
import { AgentSocketServer, agentAddress } from "../src/main/services/agent/agent-socket";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { AgentAccessLevel } from "../src/shared/prefs/prefs.types";
import { AgentHub } from "../src/main/services/agent/agent-hub";
import { AgentPrompter } from "../src/main/services/agent/agent-prompter";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Entry } from "../src/shared/fs/fs.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { isWindows } from "../src/shared/platform/platform.utils";
import { join } from "node:path";
import { localPath } from "../src/shared/path/path.utils";
import { tmpdir } from "node:os";

const relay = join(import.meta.dir, "..", "resources", "agent", "crane-mcp.cjs");

function favorite(id: string, hidden = false): Favorite {
  return {
    id,
    name: `Server ${id}`,
    protocol: "sftp",
    host: `${id}.example.com`,
    port: 22,
    username: "me",
    authMethod: "agent",
    secretStored: false,
    colorLabel: "none",
    sortOrder: 0,
    createdAt: 0,
    ...(hidden ? { hiddenFromAgents: true } : {}),
  };
}

const files = new Map<string, string>([
  ["/srv/readme.txt", "hello from the server\n"],
  ["/srv/logo.png", "\u0089PNG\u0000\u0000"],
]);

function entry(path: string): Entry {
  const content = files.get(path);
  if (content === undefined && path !== "/srv") throw new Error("No such file");
  return {
    name: path.split("/").pop() ?? "",
    path,
    kind: content === undefined ? "dir" : "file",
    size: content === undefined ? 0 : Buffer.byteLength(content),
    mtimeMs: 0,
    mode: 0o644,
    hidden: false,
  };
}

let dir: string;
let socketPath: string;
let server: AgentSocketServer;
let level: AgentAccessLevel;
let hub: AgentHub;
const enqueued: unknown[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "crane-sock-"));
  socketPath = join(dir, "agent", "crane.sock");
  level = "readOnly";
  enqueued.length = 0;
  let live = 0;
  const prompter = new AgentPrompter({ deliver: () => false, dismiss: () => {} });
  hub = new AgentHub({
    level: () => level,
    favorites: {
      list: () => [favorite("a"), favorite("h", true)],
      get: (id) => [favorite("a"), favorite("h", true)].find((f) => f.id === id) ?? null,
    },
    profileFor: (fav) => ({ host: fav.host, port: 22, username: "me", auth: { method: "agent" } }),
    sessions: {
      connect: async () => ({ sessionId: `s${++live}`, initialPath: "/srv" }),
      disconnect: () => {},
      status: () => "connected",
    },
    unfinishedUsing: () => 0,
    prompter,
    onChange: () => {},
    log: () => {},
  });
  const job: TransferJobSnapshot = {
    id: "t1",
    state: "running",
    direction: "download",
    autoPaused: false,
    label: "1 item → /secret",
    startedAt: 0,
    to: { kind: "local" },
    destDir: "/secret",
    totalFiles: 1,
    doneFiles: 0,
    skippedFiles: 0,
    skippedSymlinks: 0,
    totalBytes: 10,
    doneBytes: 5,
    bytesPerSec: 1,
    speedStats: { averageBytesPerSec: 0, medianBytesPerSec: 0, recentAverageBytesPerSec: 0, recentMedianBytesPerSec: 0 },
    speedHistory: [],
    currentFiles: [],
    errors: [],
    items: [],
  };
  const services: AgentServices = {
    hub,
    files: {
      list: async (_s, path) => ({
        path,
        entries: [...files.keys()].filter((p) => p.startsWith(`${path}/`)).map(entry),
        availBytes: null,
      }),
      stat: async (_s, path) => entry(path),
      readBytes: async (_s, path, max) => Buffer.from(files.get(path) ?? "").subarray(0, max),
      mkdir: async () => {},
      rename: async () => {},
      remove: async () => {},
      folderSize: async () => 42,
    },
    comparisons: {
      start: () => {
        throw new Error("unused");
      },
      summary: () => {
        throw new Error("unused");
      },
      page: () => {
        throw new Error("unused");
      },
      cancel: () => {},
      release: () => {},
    },
    transfers: {
      enqueue: (request, agent) => {
        enqueued.push({ request, agent });
        return "t9";
      },
      snapshots: () => [job],
      // The user's job reads from a session agents can't see.
      endpointsOf: () => ({ from: { kind: "sftp", sessionId: "user-hidden" }, to: { kind: "local" } }),
      pause: () => {},
      resume: () => {},
      cancel: () => {},
    },
    favorites: {
      list: () => [favorite("a"), favorite("h", true)],
      save: (input) => ({ ...favorite("n"), ...input }) as Favorite,
      remove: () => {},
      reorder: () => {},
    },
    bookmarks: {
      list: () => [],
      add: () => {
        throw new Error("unused");
      },
      rename: () => {
        throw new Error("unused");
      },
      remove: () => {},
      reorder: () => {},
      reassign: () => {
        throw new Error("unused");
      },
    },
    panes: () => [
      { side: "left", active: true, kind: "local", path: "/Users/me" },
      { side: "right", active: false, kind: "remote", path: "/private", favoriteId: "h" },
    ],
    userSessionVisible: () => false,
    local: { stat: async () => ({ isDir: true }), stage: async () => dir, unstage: async () => {} },
    libraryChanged: () => {},
  };
  server = new AgentSocketServer({
    socketPath: () => socketPath,
    hub,
    version: () => "0.0.0-test",
    log: () => {},
    registerTools: (mcp, agentId) => registerAgentTools(mcp, agentId, services),
  });
  await server.start();
});

afterEach(async () => {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function client(): Promise<Client> {
  const c = new Client({ name: "claude-code", version: "1.0.0" });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [relay],
      env: { ...process.env, CRANE_AGENT_SOCKET: socketPath } as Record<string, string>,
    }),
  );
  return c;
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = result.content as { type: string; text: string }[];
  return content.map((c) => c.text).join("");
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

// On Windows the user's profile folder keeps it private.
test.skipIf(isWindows)("the socket is private to this user", () => {
  expect(statSync(join(dir, "agent")).mode & 0o777).toBe(0o700);
  expect(statSync(socketPath).mode & 0o777).toBe(0o600);
});

test("a second server on the same socket refuses to start", async () => {
  const other = new AgentSocketServer({
    socketPath: () => socketPath,
    hub,
    version: () => "x",
    log: () => {},
    registerTools: () => {},
  });
  await expect(other.start()).rejects.toThrow("Another copy of Crane");
  await other.stop();
  expect(statSync(socketPath).isSocket() || isWindows).toBe(true);
  expect(server.listening).toBe(true);
  expect(existsSync(socketPath)).toBe(true);
});

test.if(isWindows)("the file names a new random pipe each time, and one left by a crash is replaced", async () => {
  const first = agentAddress(socketPath);
  expect(first).toMatch(/^\\\\\.\\pipe\\crane-agent-[0-9a-f]{32}$/);
  await server.stop();
  writeFileSync(socketPath, first ?? "");
  await server.start();
  expect(agentAddress(socketPath)).not.toBe(first);

  await server.stop();
  writeFileSync(socketPath, "someone's notes");
  await expect(server.start()).rejects.toThrow("isn't a socket");
  expect(readFileSync(socketPath, "utf8")).toBe("someone's notes");
});

test("an agent connects through the relay, reads, and is refused changes in read-only", async () => {
  const c = await client();
  try {
    await waitFor(() => hub.status({ enabled: true, listening: true }).agents[0]?.name === "Claude Code");
    const tools = await c.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("read_file");
    expect(tools.tools.find((t) => t.name === "delete")?.annotations?.destructiveHint).toBe(true);

    const connections = JSON.parse(text(await c.callTool({ name: "list_connections", arguments: {} })));
    expect(connections.favorites.map((f: { id: string }) => f.id)).toEqual(["a"]);

    const session = JSON.parse(text(await c.callTool({ name: "connect", arguments: { favoriteId: "a" } })));
    const read = JSON.parse(
      text(await c.callTool({ name: "read_file", arguments: { sessionId: session.sessionId, path: "/srv/readme.txt" } })),
    );
    expect(read.content).toBe("hello from the server\n");

    const binary = await c.callTool({ name: "read_file", arguments: { sessionId: session.sessionId, path: "/srv/logo.png" } });
    expect(binary.isError).toBe(true);
    expect(text(binary)).toContain("download");

    const refused = await c.callTool({
      name: "download",
      arguments: { sessionId: session.sessionId, remotePaths: ["/srv/readme.txt"], localFolder: dir },
    });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain("Read-only");
    expect(enqueued).toEqual([]);

    const panes = JSON.parse(text(await c.callTool({ name: "get_panes", arguments: {} })));
    expect(panes.panes[1]).toEqual({ side: "right", active: false, showing: "hidden favorite" });

    const transfers = JSON.parse(text(await c.callTool({ name: "list_transfers", arguments: {} })));
    expect(transfers.transfers[0].startedBy).toBe("the user");
    expect(transfers.transfers[0].destination).toBeUndefined();

    const hidden = await c.callTool({ name: "connect", arguments: { favoriteId: "h" } });
    expect(hidden.isError).toBe(true);
  } finally {
    await c.close();
  }
  await waitFor(() => hub.agentCount() === 0);
});

test("with full access a download is queued with the agent's name and conflict choice", async () => {
  level = "full";
  const c = await client();
  try {
    const session = JSON.parse(text(await c.callTool({ name: "connect", arguments: { favoriteId: "a" } })));
    const result = JSON.parse(
      text(
        await c.callTool({
          name: "download",
          arguments: { sessionId: session.sessionId, remotePaths: ["/srv/readme.txt"], localFolder: dir, conflict: "replace" },
        }),
      ),
    );
    expect(result).toEqual({ jobId: "t9" });
    expect(enqueued).toEqual([
      {
        request: {
          from: { kind: "sftp", sessionId: session.sessionId },
          to: { kind: "local" },
          sourceBase: "/srv",
          names: ["readme.txt"],
          destDir: localPath.fromNative(dir),
        },
        agent: { startedBy: "Claude Code", conflictPolicy: "replace" },
      },
    ]);
  } finally {
    await c.close();
  }
});

test("stopping the server disconnects agents and removes the socket", async () => {
  const c = await client();
  await waitFor(() => hub.agentCount() === 1);
  await server.stop();
  expect(hub.agentCount()).toBe(0);
  expect(() => statSync(socketPath)).toThrow();
  await c.close().catch(() => {});
});

test("the relay reports that Crane isn't running when nothing listens", async () => {
  await server.stop();
  const proc = Bun.spawn([process.execPath, relay], {
    env: { ...process.env, CRANE_AGENT_SOCKET: socketPath },
    stdin: "pipe",
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(1);
  expect(await new Response(proc.stderr).text()).toContain("Crane isn't running");
});
