import { AGENT_TEXT_MAX_BYTES, decodeTextSlice, isNotTextError, textRange } from "./agent-text";
import { AgentError, type AgentHub, type OwnedSession } from "./agent-hub";
import { type AgentFavoriteFields, agentFavoriteSave, bookmarkVisible, mergeVisibleOrder } from "./agent-library";
import type { Bookmark, BookmarkAddResult } from "@shared/bookmark/bookmark.types";
import type {
  ComparisonPage,
  ComparisonRequest,
  ComparisonStartResult,
  ComparisonSummary,
} from "@shared/comparison/comparison.types";
import type { ConflictAction, EndpointRef, TransferJobSnapshot, TransferRequest } from "@shared/transfer/transfer.types";
import type { DirListing, Entry } from "@shared/fs/fs.types";
import type { Favorite, FavoriteInput, FavoriteSecret } from "@shared/favorite/favorite.types";
import { type PathLib, localPath as localLib, remotePath as remoteLib } from "@shared/path/path.utils";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PaneReport } from "@shared/agent/agent.types";
import { TERMINAL_TRANSFER_STATES } from "@shared/transfer/transfer.constants";
import { platform } from "@shared/platform/platform.utils";
import { posix } from "path";
import { z } from "zod";

/** Entries one list_dir call returns at most. */
export const LIST_PAGE_MAX = 1000;
/** Longest a transfer_status or compare_folders call waits. */
export const MAX_WAIT_SECONDS = 300;
const POLL_MS = 500;

/** The Crane services the tools reach, injected so the tools run without Electron. */
export interface AgentServices {
  hub: AgentHub;
  files: {
    list(sessionId: string, dir: string): Promise<DirListing>;
    stat(sessionId: string, path: string): Promise<Entry>;
    readBytes(sessionId: string, path: string, maxBytes: number): Promise<Buffer>;
    mkdir(sessionId: string, path: string): Promise<void>;
    rename(sessionId: string, from: string, to: string): Promise<void>;
    remove(sessionId: string, path: string): Promise<void>;
    folderSize(sessionId: string, path: string): Promise<number | null>;
  };
  comparisons: {
    start(request: ComparisonRequest): ComparisonStartResult | Promise<ComparisonStartResult>;
    summary(id: string): ComparisonSummary;
    page(id: string, offset: number, limit: number): ComparisonPage;
    cancel(id: string): void;
    release(id: string): void;
  };
  transfers: {
    enqueue(request: TransferRequest, agent: { startedBy: string; conflictPolicy: ConflictAction }): string;
    snapshots(): TransferJobSnapshot[];
    endpointsOf(jobId: string): { from: EndpointRef; to: EndpointRef } | null;
    pause(jobId: string): void;
    resume(jobId: string): void;
    cancel(jobId: string): void;
  };
  favorites: {
    list(): Favorite[];
    save(input: FavoriteInput, secret?: FavoriteSecret | null): Favorite;
    remove(id: string): void;
    reorder(ids: string[]): void;
  };
  bookmarks: {
    list(): Bookmark[];
    add(input: unknown): BookmarkAddResult;
    rename(id: string, label: string): Bookmark;
    remove(id: string): void;
    reorder(ids: string[]): void;
    reassign(id: string, favoriteId: string): Bookmark;
  };
  /** The panes as the renderer last reported them. */
  panes(): PaneReport[];
  /** Whether a session the user opened is to a favorite agents may see. */
  userSessionVisible(sessionId: string): boolean;
  local: {
    /** Null when the path doesn't exist. */
    stat(path: string): Promise<{ isDir: boolean } | null>;
    /** Write text to a new private temp file named `name`; returns its folder. */
    stage(name: string, content: string): Promise<string>;
    unstage(dir: string): Promise<void>;
  };
  /** Favorites or bookmarks changed, so Crane's window reloads them. */
  libraryChanged(): void;
}

type ToolResult = CallToolResult;

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: message }], isError: true };
}

function iso(ms: number | undefined): string | undefined {
  return ms && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function remotePath(value: string, what = "path"): string {
  if (!value.startsWith("/")) throw new AgentError(`${what} must be an absolute path starting with /.`);
  return posix.normalize(value);
}

function localPath(value: string, what: string): string {
  if (!localLib.isAbsolute(value)) throw new AgentError(`${what} must be an absolute path on ${platform.computer}.`);
  return localLib.normalize(value);
}

/** Every item must sit in one folder, which becomes the transfer's source base. */
function commonParent(paths: string[], what: string, lib: PathLib = remoteLib): { base: string; names: string[] } {
  if (paths.length === 0) throw new AgentError(`Give at least one ${what}.`);
  const base = lib.dirname(paths[0]);
  const names = paths.map((p) => {
    if (lib.dirname(p) !== base) throw new AgentError(`Every ${what} must be in the same folder.`);
    const name = lib.basename(p);
    if (!name || lib.isRoot(p) || name === "." || name === "..") throw new AgentError(`Can't transfer ${p}.`);
    return name;
  });
  if (new Set(names).size !== names.length) throw new AgentError(`A ${what} is listed twice.`);
  return { base, names };
}

function entryView(entry: Entry): Record<string, unknown> {
  return {
    name: entry.name,
    path: entry.path,
    kind: entry.kind,
    ...(entry.targetKind ? { targetKind: entry.targetKind } : {}),
    size: entry.size,
    modified: iso(entry.mtimeMs),
    ...(entry.mode ? { mode: (entry.mode & 0o7777).toString(8).padStart(4, "0") } : {}),
  };
}

function favoriteView(favorite: Favorite): Record<string, unknown> {
  return {
    id: favorite.id,
    name: favorite.name,
    protocol: favorite.protocol,
    host: favorite.host,
    port: favorite.port,
    username: favorite.username,
    authMethod: favorite.authMethod,
    secretStored: favorite.secretStored,
    ...(favorite.privateKeyPath ? { privateKeyPath: favorite.privateKeyPath } : {}),
    ...(favorite.tlsRejectUnauthorized === false ? { tlsRejectUnauthorized: false } : {}),
    ...(favorite.s3Endpoint ? { s3Endpoint: favorite.s3Endpoint } : {}),
    ...(favorite.s3Region ? { s3Region: favorite.s3Region } : {}),
    ...(favorite.s3Bucket ? { s3Bucket: favorite.s3Bucket } : {}),
    ...(favorite.s3Preset ? { s3Preset: favorite.s3Preset } : {}),
    ...(favorite.smbShare ? { smbShare: favorite.smbShare } : {}),
    ...(favorite.smbDomain ? { smbDomain: favorite.smbDomain } : {}),
    ...(favorite.webdavRoot ? { webdavRoot: favorite.webdavRoot } : {}),
    ...(favorite.remotePath ? { remotePath: favorite.remotePath } : {}),
    ...(favorite.localPath ? { localPath: favorite.localPath } : {}),
    ...(favorite.note ? { note: favorite.note } : {}),
    colorLabel: favorite.colorLabel,
    ...(favorite.lastUsedAt ? { lastUsed: iso(favorite.lastUsedAt) } : {}),
  };
}

function sessionView(session: OwnedSession, status: string): Record<string, unknown> {
  return {
    sessionId: session.sessionId,
    favoriteId: session.favoriteId,
    favoriteName: session.favoriteName,
    initialPath: session.initialPath,
    status,
  };
}

const conflictSchema = z
  .enum(["skip", "keepBoth", "replace"])
  .default("skip")
  .describe("What to do when a file already exists at the destination. Default skip.");

const sessionIdSchema = z.string().min(1).describe("A session id from connect.");

const favoriteFieldsSchema = {
  name: z.string().min(1).max(200).optional(),
  protocol: z.enum(["sftp", "scp", "ftp", "ftps", "ftps-implicit", "s3", "smb", "webdav", "webdavs"]).optional(),
  host: z.string().max(255).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().max(255).optional(),
  authMethod: z.enum(["password", "key", "agent", "s3"]).optional(),
  privateKeyPath: z.string().max(1024).optional(),
  tlsRejectUnauthorized: z.boolean().optional(),
  s3Endpoint: z.string().max(1024).optional(),
  s3Region: z.string().max(100).optional(),
  s3Bucket: z.string().max(255).optional(),
  s3ForcePathStyle: z.boolean().optional(),
  s3Preset: z.string().max(100).optional(),
  smbShare: z.string().max(255).optional(),
  smbDomain: z.string().max(255).optional(),
  webdavRoot: z.string().max(1024).optional(),
  remotePath: z.string().max(4096).optional(),
  localPath: z.string().max(4096).optional(),
  note: z.string().max(4000).optional(),
  colorLabel: z.enum(["none", "red", "orange", "yellow", "green", "blue", "purple", "gray"]).optional(),
};

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

/**
 * Register every Crane tool for one agent connection. Reading tools work at
 * every access level; each change goes through `hub.authorize` first.
 */
export function registerAgentTools(server: McpServer, agentId: string, services: AgentServices): void {
  const { hub } = services;

  function tool<Shape extends z.ZodRawShape>(
    name: string,
    config: { title: string; description: string; input: Shape; change?: boolean; destructive?: boolean },
    run: (args: z.infer<z.ZodObject<Shape>>, signal: AbortSignal) => Promise<unknown>,
  ): void {
    server.registerTool(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: config.input,
        annotations: {
          readOnlyHint: !config.change,
          destructiveHint: !!config.destructive,
          openWorldHint: true,
        },
      },
      // The SDK has already validated args against the schema.
      (async (args: z.infer<z.ZodObject<Shape>>, extra: { signal: AbortSignal }) => {
        try {
          return ok(await run(args, extra.signal));
        } catch (err) {
          return fail(err);
        }
      }) as never,
    );
  }

  const agentName = (): string => hub.name(agentId);
  const session = (sessionId: string): OwnedSession => hub.use(agentId, sessionId);

  function jobVisible(job: TransferJobSnapshot): boolean {
    const ends = services.transfers.endpointsOf(job.id);
    if (!ends) return false;
    return [ends.from, ends.to].every(
      (ref) => ref.kind === "local" || hub.isAgentSession(ref.sessionId) || services.userSessionVisible(ref.sessionId),
    );
  }

  /** A transfer as agents see it; paths on hidden or unsaved connections are left out. */
  function jobView(job: TransferJobSnapshot): Record<string, unknown> {
    const visible = jobVisible(job);
    return {
      jobId: job.id,
      state: job.state,
      ...(job.autoPaused ? { waitingForConnection: true } : {}),
      direction: job.direction,
      startedBy: job.startedBy ?? "the user",
      ...(visible ? { label: job.label, destination: job.destDir } : {}),
      files: { total: job.totalFiles, done: job.doneFiles, skipped: job.skippedFiles },
      bytes: { total: job.totalBytes, done: job.doneBytes },
      bytesPerSecond: Math.round(job.bytesPerSec),
      started: iso(job.startedAt),
      ...(job.finishedAt ? { finished: iso(job.finishedAt) } : {}),
      ...(job.errors.length > 0
        ? { errors: visible ? job.errors.slice(0, 10) : job.errors.slice(0, 10).map((e) => ({ message: e.message })) }
        : {}),
    };
  }

  function job(jobId: string): TransferJobSnapshot {
    const found = services.transfers.snapshots().find((s) => s.id === jobId);
    if (!found) throw new AgentError(`No transfer with id ${jobId}.`);
    return found;
  }

  async function waitForJob(jobId: string, seconds: number, signal: AbortSignal): Promise<TransferJobSnapshot> {
    const deadline = Date.now() + Math.min(seconds, MAX_WAIT_SECONDS) * 1000;
    for (;;) {
      const snapshot = job(jobId);
      if (TERMINAL_TRANSFER_STATES.includes(snapshot.state) || Date.now() >= deadline || signal.aborted) return snapshot;
      await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
    }
  }

  function enqueue(request: TransferRequest, conflict: ConflictAction): string {
    return services.transfers.enqueue(request, { startedBy: agentName(), conflictPolicy: conflict });
  }

  const conflictNote = (conflict: ConflictAction): string =>
    conflict === "replace"
      ? "Existing files with the same name are replaced."
      : conflict === "keepBoth"
        ? "Existing files are kept; copies get a new name."
        : "Existing files are skipped.";

  // ── Connections ───────────────────────────────────────────────────

  tool(
    "list_connections",
    {
      title: "List saved connections",
      description:
        "List the favorites (saved connections) agents may use. Connect to one with connect. Passwords and keys are never shown.",
      input: {},
    },
    async () => ({ favorites: hub.visibleFavorites().map(favoriteView) }),
  );

  tool(
    "connect",
    {
      title: "Connect to a favorite",
      description:
        "Open a session to a favorite and return its sessionId. If the favorite has no saved password, Crane asks the user for it. Sessions are yours alone and close after 10 idle minutes.",
      input: { favoriteId: z.string().min(1) },
    },
    async ({ favoriteId }) => {
      const owned = await hub.connect(agentId, favoriteId);
      return sessionView(owned, "connected");
    },
  );

  tool(
    "disconnect",
    {
      title: "Disconnect a session",
      description:
        "Close one of your sessions. If a transfer still uses it, the session passes to the user and closes after the transfer.",
      input: { sessionId: sessionIdSchema },
    },
    async ({ sessionId }) => {
      const result = hub.closeSession(agentId, sessionId);
      return result === "closed"
        ? { closed: true }
        : { closed: false, handedOver: true, note: "Unfinished transfers keep running and stay in Crane's transfer queue." };
    },
  );

  tool(
    "list_sessions",
    { title: "List your sessions", description: "List the sessions you opened with connect.", input: {} },
    async () => ({
      sessions: hub.sessionsOf(agentId).map((s) => {
        let status = "disconnected";
        try {
          session(s.sessionId);
          status = "connected";
        } catch {
          // Closed or hidden since; reported as disconnected.
        }
        return sessionView(s, status);
      }),
    }),
  );

  // ── Reading ───────────────────────────────────────────────────────

  tool(
    "list_dir",
    {
      title: "List a folder",
      description: `List a remote folder. Returns up to ${LIST_PAGE_MAX} entries; pass nextCursor back as cursor for the rest.`,
      input: {
        sessionId: sessionIdSchema,
        path: z.string().min(1).describe("Absolute remote path."),
        cursor: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(LIST_PAGE_MAX).optional(),
        includeHidden: z.boolean().default(true),
      },
    },
    async ({ sessionId, path, cursor, limit, includeHidden }) => {
      session(sessionId);
      const listing = await services.files.list(sessionId, remotePath(path));
      const entries = listing.entries
        .filter((entry) => includeHidden || !entry.hidden)
        .sort((a, b) => a.name.localeCompare(b.name));
      const start = cursor ?? 0;
      const size = limit ?? LIST_PAGE_MAX;
      const page = entries.slice(start, start + size);
      return {
        path: listing.path,
        total: entries.length,
        entries: page.map(entryView),
        ...(start + size < entries.length ? { nextCursor: start + size } : {}),
      };
    },
  );

  tool(
    "stat",
    {
      title: "Get file info",
      description: "Get the kind, size, modification time and permissions of a remote path.",
      input: { sessionId: sessionIdSchema, path: z.string().min(1) },
    },
    async ({ sessionId, path }) => {
      session(sessionId);
      return entryView(await services.files.stat(sessionId, remotePath(path)));
    },
  );

  tool(
    "read_file",
    {
      title: "Read a text file",
      description: `Read a remote UTF-8 text file, up to ${AGENT_TEXT_MAX_BYTES / 1024} KB per call. Use offset and length for a byte range within the first 8 MB; nextOffset continues. Binary files aren't returned: use download.`,
      input: {
        sessionId: sessionIdSchema,
        path: z.string().min(1),
        offset: z.number().int().min(0).optional(),
        length: z.number().int().min(1).max(AGENT_TEXT_MAX_BYTES).optional(),
      },
    },
    async ({ sessionId, path, offset, length }) => {
      session(sessionId);
      const target = remotePath(path);
      const info = await services.files.stat(sessionId, target);
      if (info.kind === "dir" || info.targetKind === "dir") throw new AgentError(`${target} is a folder. Use list_dir.`);
      const range = textRange(info.size, offset, length);
      const end = range.offset + range.length;
      const bytes = end === 0 ? Buffer.alloc(0) : await services.files.readBytes(sessionId, target, end);
      const slice = bytes.subarray(range.offset, end);
      const atEnd = range.offset + slice.length >= info.size;
      try {
        const decoded = decodeTextSlice(slice, range.offset, atEnd);
        const next = decoded.offset + decoded.bytes;
        return {
          path: target,
          size: info.size,
          offset: decoded.offset,
          bytes: decoded.bytes,
          ...(next < info.size ? { nextOffset: next } : {}),
          content: decoded.text,
        };
      } catch (err) {
        if (isNotTextError(err)) {
          throw new AgentError(`${target} isn't UTF-8 text. Use download to copy it to ${platform.computer} instead.`);
        }
        throw err;
      }
    },
  );

  tool(
    "folder_size",
    {
      title: "Measure a folder",
      description: "Total bytes of every file under a remote folder. Large folders can take a while.",
      input: { sessionId: sessionIdSchema, path: z.string().min(1) },
    },
    async ({ sessionId, path }) => {
      session(sessionId);
      const bytes = await services.files.folderSize(sessionId, remotePath(path));
      if (bytes === null) throw new AgentError("The size couldn't be measured. Try again.");
      return { path, bytes };
    },
  );

  tool(
    "compare_folders",
    {
      title: "Compare two folders",
      description:
        "Compare a source and a destination folder by name, size and modification time, and list what differs. Both sides must be your sessions; they may be the same session.",
      input: {
        sourceSessionId: sessionIdSchema,
        sourcePath: z.string().min(1),
        destinationSessionId: sessionIdSchema,
        destinationPath: z.string().min(1),
        limit: z.number().int().min(1).max(2000).default(500).describe("Most differences to return."),
      },
    },
    async ({ sourceSessionId, sourcePath, destinationSessionId, destinationPath, limit }, signal) => {
      session(sourceSessionId);
      session(destinationSessionId);
      const started = await services.comparisons.start({
        source: { ref: { kind: "sftp", sessionId: sourceSessionId }, path: remotePath(sourcePath) },
        destination: { ref: { kind: "sftp", sessionId: destinationSessionId }, path: remotePath(destinationPath) },
      });
      if (!started.ok) throw new AgentError(started.message);
      const id = started.summary.comparisonId;
      try {
        const deadline = Date.now() + MAX_WAIT_SECONDS * 1000;
        let summary = started.summary;
        while (summary.status === "scanning") {
          if (signal.aborted || Date.now() >= deadline) {
            services.comparisons.cancel(id);
            throw new AgentError("The comparison took too long and was stopped. Compare smaller folders.");
          }
          await sleep(POLL_MS, signal);
          summary = services.comparisons.summary(id);
        }
        if (summary.status !== "complete") throw new AgentError(`The comparison stopped: ${summary.status}.`);
        const differences: Record<string, unknown>[] = [];
        for (let offset = 0; offset < summary.total && differences.length < limit; offset += 500) {
          const page = services.comparisons.page(id, offset, 500);
          for (const entry of page.entries) {
            if (entry.classification === "same-metadata" || entry.classification === "matched-directory") continue;
            differences.push({
              path: entry.relPath,
              difference: entry.classification,
              ...(entry.source
                ? {
                    source: {
                      kind: entry.source.kind,
                      size: entry.source.size,
                      modified: iso(entry.source.mtimeMs ?? undefined),
                    },
                  }
                : {}),
              ...(entry.destination
                ? {
                    destination: {
                      kind: entry.destination.kind,
                      size: entry.destination.size,
                      modified: iso(entry.destination.mtimeMs ?? undefined),
                    },
                  }
                : {}),
              ...(entry.reason ? { reason: entry.reason } : {}),
            });
            if (differences.length >= limit) break;
          }
        }
        const unchanged = summary.counts["same-metadata"] + summary.counts["matched-directory"];
        return {
          counts: summary.counts,
          differences,
          ...(summary.total - unchanged > differences.length ? { truncated: true } : {}),
        };
      } finally {
        services.comparisons.release(id);
      }
    },
  );

  tool(
    "get_panes",
    {
      title: "See what Crane shows",
      description: `What each of Crane's panes is showing: ${platform.computer} or a favorite, and the folder. Connections that aren't saved favorites, and hidden ones, are reported without details. To browse a pane's folder, connect to its favorite yourself.`,
      input: {},
    },
    async () => ({
      panes: services.panes().map((pane) => {
        if (pane.kind === "none") return { side: pane.side, active: pane.active, showing: "nothing" };
        if (pane.kind === "local") return { side: pane.side, active: pane.active, showing: platform.computer, path: pane.path };
        if (!pane.favoriteId) return { side: pane.side, active: pane.active, showing: "unsaved connection" };
        if (!hub.isVisibleFavorite(pane.favoriteId))
          return { side: pane.side, active: pane.active, showing: "hidden favorite" };
        const favorite = hub.favorite(pane.favoriteId);
        return {
          side: pane.side,
          active: pane.active,
          showing: "favorite",
          favoriteId: favorite.id,
          favoriteName: favorite.name,
          path: pane.path,
        };
      }),
    }),
  );

  const visibleBookmarks = (): Bookmark[] =>
    services.bookmarks
      .list()
      .filter((b) =>
        bookmarkVisible(b, (id) => !hub.isVisibleFavorite(id) && services.favorites.list().some((f) => f.id === id)),
      );

  function bookmark(id: string): Bookmark {
    const found = visibleBookmarks().find((b) => b.id === id);
    if (!found) throw new AgentError(`No bookmark with id ${id}.`);
    return found;
  }

  tool(
    "list_bookmarks",
    {
      title: "List bookmarks",
      description: `List bookmarked folders, on ${platform.computer} or on a favorite.`,
      input: {},
    },
    async () => ({
      bookmarks: visibleBookmarks().map((b) => ({
        id: b.id,
        label: b.label,
        location: b.location,
        path: b.path,
        ...(b.favoriteId ? { favoriteId: b.favoriteId } : {}),
        status: b.status,
      })),
    }),
  );

  tool(
    "list_transfers",
    {
      title: "List transfers",
      description: "List every transfer in Crane's queue, including the user's and other agents'.",
      input: {},
    },
    async () => ({ transfers: services.transfers.snapshots().map(jobView) }),
  );

  tool(
    "transfer_status",
    {
      title: "Check a transfer",
      description: `Get a transfer's progress. With waitSeconds (up to ${MAX_WAIT_SECONDS}), wait until it finishes or the time runs out.`,
      input: { jobId: z.string().min(1), waitSeconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0) },
    },
    async ({ jobId, waitSeconds }, signal) => jobView(await waitForJob(jobId, waitSeconds, signal)),
  );

  // ── Transfers (changes) ───────────────────────────────────────────

  tool(
    "download",
    {
      title: `Download to ${platform.computer}`,
      description: `Copy remote files or folders into a folder on ${platform.computer}. Every path must be in the same remote folder. Returns a jobId at once; check it with transfer_status. The transfer keeps going if you disconnect.`,
      input: {
        sessionId: sessionIdSchema,
        remotePaths: z.array(z.string().min(1)).min(1).max(500),
        localFolder: z.string().min(1).describe(`Absolute path of an existing folder on ${platform.computer}.`),
        conflict: conflictSchema,
      },
      change: true,
    },
    async ({ sessionId, remotePaths, localFolder, conflict }) => {
      const owned = session(sessionId);
      const { base, names } = commonParent(
        remotePaths.map((p) => remotePath(p)),
        "remote path",
      );
      const dest = localPath(localFolder, "localFolder");
      const st = await services.local.stat(dest);
      if (!st?.isDir) throw new AgentError(`${dest} isn't a folder on ${platform.computer}.`);
      await hub.authorize(agentId, {
        action: `Download ${names.length} item${names.length === 1 ? "" : "s"} from ${owned.favoriteName} to ${dest}`,
        details: [
          ...names.slice(0, 20),
          ...(names.length > 20 ? [`and ${names.length - 20} more`] : []),
          conflictNote(conflict),
        ],
      });
      const jobId = enqueue(
        { from: { kind: "sftp", sessionId }, to: { kind: "local" }, sourceBase: base, names, destDir: dest },
        conflict,
      );
      return { jobId };
    },
  );

  tool(
    "upload",
    {
      title: `Upload from ${platform.computer}`,
      description: `Copy files or folders from ${platform.computer} into a remote folder. Every local path must be in the same folder. Returns a jobId at once.`,
      input: {
        localPaths: z.array(z.string().min(1)).min(1).max(500),
        sessionId: sessionIdSchema,
        remoteFolder: z.string().min(1),
        conflict: conflictSchema,
      },
      change: true,
    },
    async ({ localPaths, sessionId, remoteFolder, conflict }) => {
      const owned = session(sessionId);
      const { base, names } = commonParent(
        localPaths.map((p) => localPath(p, "Each local path")),
        "local path",
        localLib,
      );
      for (const name of names) {
        if (!(await services.local.stat(localLib.join(base, name))))
          throw new AgentError(`${localLib.join(base, name)} doesn't exist.`);
      }
      const dest = remotePath(remoteFolder, "remoteFolder");
      await hub.authorize(agentId, {
        action: `Upload ${names.length} item${names.length === 1 ? "" : "s"} from ${base} to ${dest} on ${owned.favoriteName}`,
        details: [
          ...names.slice(0, 20),
          ...(names.length > 20 ? [`and ${names.length - 20} more`] : []),
          conflictNote(conflict),
        ],
      });
      return {
        jobId: enqueue(
          { from: { kind: "local" }, to: { kind: "sftp", sessionId }, sourceBase: base, names, destDir: dest },
          conflict,
        ),
      };
    },
  );

  tool(
    "copy_remote",
    {
      title: "Copy between servers",
      description:
        "Copy files or folders from one of your sessions to another (or within one). Every path must be in the same folder. Returns a jobId at once.",
      input: {
        fromSessionId: sessionIdSchema,
        paths: z.array(z.string().min(1)).min(1).max(500),
        toSessionId: sessionIdSchema,
        destinationFolder: z.string().min(1),
        conflict: conflictSchema,
      },
      change: true,
    },
    async ({ fromSessionId, paths, toSessionId, destinationFolder, conflict }) => {
      const from = session(fromSessionId);
      const to = session(toSessionId);
      const { base, names } = commonParent(
        paths.map((p) => remotePath(p)),
        "path",
      );
      const dest = remotePath(destinationFolder, "destinationFolder");
      await hub.authorize(agentId, {
        action: `Copy ${names.length} item${names.length === 1 ? "" : "s"} from ${from.favoriteName} to ${dest} on ${to.favoriteName}`,
        details: [
          ...names.slice(0, 20),
          ...(names.length > 20 ? [`and ${names.length - 20} more`] : []),
          conflictNote(conflict),
        ],
      });
      return {
        jobId: enqueue(
          {
            from: { kind: "sftp", sessionId: fromSessionId },
            to: { kind: "sftp", sessionId: toSessionId },
            sourceBase: base,
            names,
            destDir: dest,
          },
          conflict,
        ),
      };
    },
  );

  for (const [name, verb, run] of [
    ["pause_transfer", "Pause", (id: string) => services.transfers.pause(id)],
    ["resume_transfer", "Resume", (id: string) => services.transfers.resume(id)],
    ["cancel_transfer", "Cancel", (id: string) => services.transfers.cancel(id)],
  ] as const) {
    tool(
      name,
      {
        title: `${verb} a transfer`,
        description: `${verb} any transfer in Crane's queue, including the user's.`,
        input: { jobId: z.string().min(1) },
        change: true,
        destructive: name === "cancel_transfer",
      },
      async ({ jobId }) => {
        const current = job(jobId);
        const label = jobVisible(current) ? current.label : `transfer ${jobId}`;
        await hub.authorize(agentId, {
          action: `${verb} ${label}`,
          details: [`Started by ${current.startedBy ?? "you"}`],
        });
        run(jobId);
        return jobView(job(jobId));
      },
    );
  }

  // ── Files (changes) ───────────────────────────────────────────────

  tool(
    "mkdir",
    {
      title: "Create a folder",
      description: "Create a remote folder. Its parent must exist.",
      input: { sessionId: sessionIdSchema, path: z.string().min(1) },
      change: true,
    },
    async ({ sessionId, path }) => {
      const owned = session(sessionId);
      const target = remotePath(path);
      await hub.authorize(agentId, { action: `Create folder ${target} on ${owned.favoriteName}` });
      await services.files.mkdir(sessionId, target);
      return { created: target };
    },
  );

  tool(
    "rename",
    {
      title: "Rename or move",
      description: "Rename a remote file or folder, or move it within the same server.",
      input: { sessionId: sessionIdSchema, from: z.string().min(1), to: z.string().min(1) },
      change: true,
    },
    async ({ sessionId, from, to }) => {
      const owned = session(sessionId);
      const source = remotePath(from, "from");
      const target = remotePath(to, "to");
      await hub.authorize(agentId, { action: `Rename on ${owned.favoriteName}`, details: [source, `→ ${target}`] });
      await services.files.rename(sessionId, source, target);
      return { renamed: source, to: target };
    },
  );

  tool(
    "delete",
    {
      title: "Delete",
      description: "Delete remote files or folders. A folder is deleted with everything inside it. This can't be undone.",
      input: { sessionId: sessionIdSchema, paths: z.array(z.string().min(1)).min(1).max(200) },
      change: true,
      destructive: true,
    },
    async ({ sessionId, paths }) => {
      const owned = session(sessionId);
      const targets = [...new Set(paths.map((p) => remotePath(p)))];
      if (targets.includes("/")) throw new AgentError("Crane won't delete the root folder.");
      const details: string[] = [];
      for (const target of targets) {
        const info = await services.files.stat(sessionId, target);
        details.push(info.kind === "dir" ? `${target} (folder, including everything inside)` : target);
      }
      await hub.authorize(agentId, {
        action: `Delete ${targets.length} item${targets.length === 1 ? "" : "s"} on ${owned.favoriteName}`,
        details,
      });
      const deleted: string[] = [];
      for (const target of targets) {
        try {
          await services.files.remove(sessionId, target);
          deleted.push(target);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          throw new AgentError(`Deleted ${deleted.length} of ${targets.length}; stopped at ${target}: ${message}`);
        }
      }
      return { deleted };
    },
  );

  tool(
    "write_file",
    {
      title: "Write a text file",
      description: `Write UTF-8 text to a remote file, up to ${AGENT_TEXT_MAX_BYTES / 1024} KB. Fails if the file exists unless replace is true. Waits until the upload finishes.`,
      input: {
        sessionId: sessionIdSchema,
        path: z.string().min(1),
        content: z.string(),
        replace: z.boolean().default(false),
      },
      change: true,
      destructive: true,
    },
    async ({ sessionId, path, content, replace }, signal) => {
      const owned = session(sessionId);
      const target = remotePath(path);
      const name = posix.basename(target);
      if (!name || target === "/") throw new AgentError("path must name a file.");
      const size = Buffer.byteLength(content, "utf8");
      if (size > AGENT_TEXT_MAX_BYTES) throw new AgentError(`content is ${size} bytes; the limit is ${AGENT_TEXT_MAX_BYTES}.`);
      let exists = false;
      try {
        const info = await services.files.stat(sessionId, target);
        if (info.kind === "dir") throw new AgentError(`${target} is a folder.`);
        exists = true;
      } catch (err) {
        if (err instanceof AgentError) throw err;
      }
      if (exists && !replace) throw new AgentError(`${target} already exists. Pass replace: true to overwrite it.`);
      await hub.authorize(agentId, {
        action: `${exists ? "Replace" : "Create"} ${target} on ${owned.favoriteName}`,
        details: [`${size} bytes of text`],
      });
      const dir = await services.local.stage(name, content);
      try {
        const jobId = enqueue(
          {
            from: { kind: "local" },
            to: { kind: "sftp", sessionId },
            sourceBase: dir,
            names: [name],
            destDir: posix.dirname(target),
          },
          replace ? "replace" : "skip",
        );
        let done = await waitForJob(jobId, MAX_WAIT_SECONDS, signal);
        while (!TERMINAL_TRANSFER_STATES.includes(done.state) && !signal.aborted) {
          done = await waitForJob(jobId, MAX_WAIT_SECONDS, signal);
        }
        if (done.state !== "completed") {
          if (!TERMINAL_TRANSFER_STATES.includes(done.state)) services.transfers.cancel(jobId);
          throw new AgentError(
            `The write ${done.state === "canceled" ? "was canceled" : "failed"}${done.errors[0] ? `: ${done.errors[0].message}` : "."}`,
          );
        }
        if (done.skippedFiles > 0) throw new AgentError(`${target} appeared before the write finished and was left as it was.`);
        return { written: target, bytes: size };
      } finally {
        await services.local.unstage(dir);
      }
    },
  );

  // ── Favorites and bookmarks (changes) ─────────────────────────────

  tool(
    "save_favorite",
    {
      title: "Create or edit a favorite",
      description:
        "Create a favorite, or edit one by passing its id with only the fields to change. Agents can't set passwords or keys: the user adds them in Crane, or Crane asks on connect. Changing where a favorite points clears its saved password.",
      input: { id: z.string().min(1).optional(), ...favoriteFieldsSchema },
      change: true,
    },
    async ({ id, ...fields }) => {
      const existing = id ? hub.favorite(id) : null;
      const { input, clearSecret } = agentFavoriteSave(existing, fields as AgentFavoriteFields);
      await hub.authorize(agentId, {
        action: existing ? `Edit favorite ${existing.name}` : `Create favorite ${input.name}`,
        details: [
          `${input.protocol}://${input.username ? `${input.username}@` : ""}${input.host}:${input.port}`,
          ...(clearSecret ? ["Its saved password or passphrase will be removed."] : []),
        ],
      });
      const saved = services.favorites.save(input, clearSecret ? null : undefined);
      services.libraryChanged();
      return { favorite: favoriteView(saved), ...(clearSecret ? { note: "The saved password was removed." } : {}) };
    },
  );

  tool(
    "delete_favorite",
    {
      title: "Delete a favorite",
      description: "Delete a favorite and its saved password. Bookmarks on it stay, marked as missing their favorite.",
      input: { id: z.string().min(1) },
      change: true,
      destructive: true,
    },
    async ({ id }) => {
      const favorite = hub.favorite(id);
      await hub.authorize(agentId, { action: `Delete favorite ${favorite.name}` });
      services.favorites.remove(id);
      services.libraryChanged();
      return { deleted: id };
    },
  );

  tool(
    "reorder_favorites",
    {
      title: "Reorder favorites",
      description: "Set the order of the favorites list. Pass every id from list_connections exactly once.",
      input: { ids: z.array(z.string().min(1)).min(1) },
      change: true,
    },
    async ({ ids }) => {
      const all = services.favorites.list();
      const visible = new Set(hub.visibleFavorites().map((f) => f.id));
      const merged = mergeVisibleOrder(
        all.map((f) => f.id),
        visible,
        ids,
      );
      await hub.authorize(agentId, { action: "Reorder favorites" });
      services.favorites.reorder(merged);
      services.libraryChanged();
      return { order: ids };
    },
  );

  tool(
    "add_bookmark",
    {
      title: "Add a bookmark",
      description: `Bookmark a folder on ${platform.computer} (location local) or on a favorite (location remote, with favoriteId).`,
      input: {
        label: z.string().min(1).max(200),
        location: z.enum(["local", "remote"]),
        path: z.string().min(1),
        favoriteId: z.string().min(1).optional(),
      },
      change: true,
    },
    async ({ label, location, path, favoriteId }) => {
      if (location === "remote") {
        if (!favoriteId) throw new AgentError("A remote bookmark needs favoriteId.");
        hub.favorite(favoriteId);
      } else if (favoriteId) throw new AgentError("A local bookmark has no favoriteId.");
      const target = location === "remote" ? remotePath(path) : localPath(path, "path");
      await hub.authorize(agentId, { action: `Add bookmark ${label}`, details: [target] });
      const result = services.bookmarks.add({ label, location, path: target, ...(favoriteId ? { favoriteId } : {}) });
      services.libraryChanged();
      return { bookmark: result.bookmark, created: result.created };
    },
  );

  tool(
    "rename_bookmark",
    {
      title: "Rename a bookmark",
      description: "Change a bookmark's label.",
      input: { id: z.string().min(1), label: z.string().min(1).max(200) },
      change: true,
    },
    async ({ id, label }) => {
      const current = bookmark(id);
      await hub.authorize(agentId, { action: `Rename bookmark ${current.label} to ${label}` });
      const renamed = services.bookmarks.rename(id, label);
      services.libraryChanged();
      return { bookmark: renamed };
    },
  );

  tool(
    "remove_bookmark",
    {
      title: "Remove a bookmark",
      description: "Remove a bookmark. The folder itself isn't touched.",
      input: { id: z.string().min(1) },
      change: true,
    },
    async ({ id }) => {
      const current = bookmark(id);
      await hub.authorize(agentId, { action: `Remove bookmark ${current.label}` });
      services.bookmarks.remove(id);
      services.libraryChanged();
      return { removed: id };
    },
  );

  tool(
    "reorder_bookmarks",
    {
      title: "Reorder bookmarks",
      description: "Set the order of the bookmarks list. Pass every id from list_bookmarks exactly once.",
      input: { ids: z.array(z.string().min(1)).min(1) },
      change: true,
    },
    async ({ ids }) => {
      const all = services.bookmarks.list();
      const visible = new Set(visibleBookmarks().map((b) => b.id));
      const merged = mergeVisibleOrder(
        all.map((b) => b.id),
        visible,
        ids,
      );
      await hub.authorize(agentId, { action: "Reorder bookmarks" });
      services.bookmarks.reorder(merged);
      services.libraryChanged();
      return { order: ids };
    },
  );

  tool(
    "reassign_bookmark",
    {
      title: "Point a bookmark at another favorite",
      description: "Point a remote bookmark at a different favorite, for example after its favorite was deleted or changed.",
      input: { id: z.string().min(1), favoriteId: z.string().min(1) },
      change: true,
    },
    async ({ id, favoriteId }) => {
      const current = bookmark(id);
      const favorite = hub.favorite(favoriteId);
      await hub.authorize(agentId, { action: `Point bookmark ${current.label} at ${favorite.name}` });
      const updated = services.bookmarks.reassign(id, favoriteId);
      services.libraryChanged();
      return { bookmark: updated };
    },
  );
}
