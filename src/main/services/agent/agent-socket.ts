import { type Server, type Socket, connect, createServer } from "net";
import { chmodSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import type { AgentHub } from "./agent-hub";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { dirname } from "path";
import { isWindows } from "@shared/platform/platform.utils";
import { randomBytes } from "crypto";

/** macOS limits a Unix socket path to 104 bytes, the terminating NUL included. */
export const MAX_SOCKET_PATH_BYTES = 103;
const PIPE_PREFIX = "\\\\.\\pipe\\crane-agent-";

/**
 * Where to connect for the server behind `socketPath`. Windows has no socket
 * files, so Crane listens on a named pipe and writes its name into a file at
 * that path. Pipe names are visible to every user and anyone may claim a free
 * one, so the name is random each time and only the file, inside this user's
 * profile, says which pipe is Crane's. `resources/agent/crane-mcp.cjs` reads it
 * the same way. Null when the file names no such pipe.
 */
export function agentAddress(socketPath: string): string | null {
  if (!isWindows) return socketPath;
  const pipe = readFileSync(socketPath, "utf8").trim();
  return pipe.startsWith(PIPE_PREFIX) ? pipe : null;
}

/** More connections than this at once are refused. */
export const MAX_AGENT_CONNECTIONS = 16;

const KNOWN_CLIENTS: Record<string, string> = {
  "claude-code": "Claude Code",
  "claude-ai": "Claude Desktop",
  "t3-code": "T3 Code",
  t3code: "T3 Code",
};

/** A readable name for the agent from the client info it sent. */
export function agentDisplayName(info: { name?: string; title?: string } | undefined): string {
  const title = info?.title?.trim();
  if (title) return title;
  const name = info?.name?.trim() ?? "";
  return KNOWN_CLIENTS[name.toLowerCase()] ?? (name || "Agent");
}

export interface AgentSocketOptions {
  /** Read when the server starts, after Electron's paths are final. */
  socketPath: () => string;
  hub: AgentHub;
  version: () => string;
  /** Register the tools for one agent connection. */
  registerTools: (server: McpServer, agentId: string) => void;
  log: (message: string) => void;
}

const INSTRUCTIONS =
  "Crane is the user's file manager for SFTP, SCP, FTP, FTPS, SMB, WebDAV and S3. Use list_connections, then connect to a favorite to get a sessionId for file tools. Transfers return a jobId immediately and keep running in Crane even if you disconnect; check them with transfer_status. The user chooses what agents may change in Crane's settings, so a change may be refused or need their approval.";

/** Whether something already answers on the socket path. */
function probe(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = connect(path);
    const done = (alive: boolean): void => {
      client.removeAllListeners();
      client.destroy();
      resolve(alive);
    };
    client.once("connect", () => done(true));
    client.once("error", () => done(false));
    setTimeout(() => done(false), 1000).unref();
  });
}

/**
 * Serves MCP to agents over a Unix socket only this user can open, or a named
 * pipe on Windows. Each connection is one agent with its own MCP server instance.
 */
export class AgentSocketServer {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private boundPath: string | null = null;

  constructor(private readonly options: AgentSocketOptions) {}

  get listening(): boolean {
    return this.server?.listening ?? false;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const socketPath = this.options.socketPath();
    if (!isWindows && Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
      throw new Error(`The agent socket path is too long for macOS: ${socketPath}`);
    }
    const dir = dirname(socketPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error(`${dir} isn't a folder.`);
    if (typeof process.getuid === "function" && dirStat.uid !== process.getuid()) {
      throw new Error(`${dir} belongs to another user.`);
    }
    chmodSync(dir, 0o700);

    let existing: ReturnType<typeof lstatSync> | null = null;
    try {
      existing = lstatSync(socketPath);
    } catch {
      existing = null;
    }
    if (existing) {
      const address = existing.isSocket() || (isWindows && existing.isFile()) ? agentAddress(socketPath) : null;
      if (!address) throw new Error(`${socketPath} exists and isn't a socket.`);
      if (await probe(address)) throw new Error("Another copy of Crane is already serving agents.");
      unlinkSync(socketPath);
    }

    const address = isWindows ? PIPE_PREFIX + randomBytes(16).toString("hex") : socketPath;
    const server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, () => {
        server.off("error", reject);
        resolve();
      });
    });
    if (isWindows) {
      try {
        writeFileSync(socketPath, address, { mode: 0o600 });
      } catch (err) {
        server.close();
        throw err;
      }
    }
    // Only a socket this server bound is ever removed, never another Crane's.
    this.boundPath = socketPath;
    chmodSync(socketPath, 0o600);
    server.on("error", (err) => this.options.log(`Agent socket error: ${err.message}`));
    this.server = server;
    this.options.log(`Agent access listening on ${socketPath}`);
  }

  private accept(socket: Socket): void {
    if (this.sockets.size >= MAX_AGENT_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    const { hub } = this.options;
    const agentId = hub.register("Agent", () => socket.destroy());
    const mcp = new McpServer({ name: "crane", version: this.options.version() }, { instructions: INSTRUCTIONS });
    mcp.server.oninitialized = () => hub.rename(agentId, agentDisplayName(mcp.server.getClientVersion()));
    this.options.registerTools(mcp, agentId);
    const transport = new StdioServerTransport(socket, socket);
    let closed = false;
    const close = (): void => {
      if (closed) return;
      closed = true;
      this.sockets.delete(socket);
      hub.unregister(agentId);
      void mcp.close().catch(() => {});
    };
    socket.on("close", close);
    socket.on("error", () => socket.destroy());
    mcp.connect(transport).catch((err: unknown) => {
      this.options.log(`Agent connection failed: ${err instanceof Error ? err.message : String(err)}`);
      socket.destroy();
    });
  }

  /** Stop accepting agents and disconnect every one; their transfers are handed over. */
  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of [...this.sockets]) socket.destroy();
    this.options.hub.disconnectAll();
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // Unlink at once: on quit the process may exit before close settles.
    try {
      if (this.boundPath) unlinkSync(this.boundPath);
      this.boundPath = null;
    } catch {
      // Already removed by close.
    }
    await closed;
  }
}
