import * as bookmarks from "../services/bookmark-store.service";
import * as favorites from "../services/favorite-store.service";
import type { AgentPromptAnswer, AgentSetup, AgentStatus, PaneReport } from "@shared/agent/agent.types";
import { BrowserWindow, app } from "electron";
import { agentSetupFor, appImageRelay } from "../services/agent/agent-setup";
import { chmod, mkdtemp, rm, stat, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { enqueueCopy, onTransferSettled, transferQueue } from "./transfer";
import { folderSizes, onSessionStatus, remoteFiles, sessionManager } from "./sftp";
import { homedir, tmpdir } from "os";
import { isLinux, isWindows } from "@shared/platform/platform.utils";
import { AgentHub } from "../services/agent/agent-hub";
import { AgentPrompter } from "../services/agent/agent-prompter";
import { AgentSocketServer } from "../services/agent/agent-socket";
import { appImagePath } from "../services/linux-package";
import { broadcast } from "../utils/broadcast";
import { directoryComparisons } from "./comparison";
import { favoriteMatchesProfile } from "@shared/favorite/favorite.utils";
import { favoriteProfile } from "./favorite";
import { getPreferences } from "../services/prefs-store";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { localPath } from "@shared/path/path.utils";
import { log } from "../services/logger";
import { registerAgentTools } from "../services/agent/agent-tools";

/** Where the socket lives: a folder only this user can open, inside Crane's data folder. */
export function agentSocketPath(): string {
  return join(app.getPath("userData"), "agent", "crane.sock");
}

/** Where the relay looks when CRANE_AGENT_SOCKET isn't set. */
function defaultSocketPath(): string {
  return join(isLinux ? join(homedir(), ".config") : app.getPath("appData"), "Crane", "agent", "crane.sock");
}

/** The command agents run when Crane is an AppImage, next to the socket. */
function appImageRelayPath(): string {
  return join(dirname(agentSocketPath()), "crane-mcp");
}

let changeQueued = false;
function statusChanged(): void {
  if (changeQueued) return;
  changeQueued = true;
  setImmediate(() => {
    changeQueued = false;
    broadcast(ipcContract.agent.onChange, agentStatus());
  });
}

function bringForward(): void {
  const win = BrowserWindow.getAllWindows().find((w) => !w.isDestroyed());
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

const prompter = new AgentPrompter({
  deliver: (prompt) => {
    const windows = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && !w.webContents.isDestroyed());
    if (windows.length === 0) return false;
    broadcast(ipcContract.agent.onPrompt, prompt);
    bringForward();
    return true;
  },
  dismiss: (requestId) => broadcast(ipcContract.agent.onPromptClosed, requestId),
});

function sessionStatusOrNull(sessionId: string): ReturnType<typeof sessionManager.status> | null {
  try {
    return sessionManager.status(sessionId);
  } catch {
    return null;
  }
}

export const agentHub = new AgentHub({
  level: () => getPreferences().agentAccessLevel,
  favorites: { list: () => favorites.listFavorites(), get: (id) => favorites.getFavorite(id) },
  profileFor: (favorite, secret) => favoriteProfile(favorite, secret),
  sessions: {
    connect: (profile) => sessionManager.connect(profile),
    disconnect: (sessionId) => sessionManager.disconnect(sessionId),
    status: sessionStatusOrNull,
  },
  unfinishedUsing: (sessionId) => transferQueue.unfinishedUsing(sessionId),
  prompter,
  onChange: statusChanged,
  log: (message) => log("agent", message),
});

let paneReports: PaneReport[] = [];

function validPaneReports(value: unknown): PaneReport[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item): PaneReport[] => {
    if (item === null || typeof item !== "object") return [];
    const r = item as Record<string, unknown>;
    if (r.side !== "left" && r.side !== "right") return [];
    if (r.kind !== "local" && r.kind !== "remote" && r.kind !== "none") return [];
    return [
      {
        side: r.side,
        active: r.active === true,
        kind: r.kind,
        path: typeof r.path === "string" ? r.path : "",
        ...(typeof r.favoriteId === "string" ? { favoriteId: r.favoriteId } : {}),
      },
    ];
  });
}

/** A session the user opened counts as visible when it matches a favorite agents may see, and no hidden one. */
function userSessionVisible(sessionId: string): boolean {
  let profile;
  try {
    profile = sessionManager.profileOf(sessionId);
  } catch {
    return false;
  }
  const matching = favorites.listFavorites().filter((f) => favoriteMatchesProfile(f, profile));
  return matching.length > 0 && matching.every((f) => !f.hiddenFromAgents);
}

const socketServer = new AgentSocketServer({
  socketPath: agentSocketPath,
  hub: agentHub,
  version: () => app.getVersion(),
  log: (message) => log("agent", message),
  registerTools: (server, agentId) =>
    registerAgentTools(server, agentId, {
      hub: agentHub,
      files: {
        list: (sessionId, dir) => remoteFiles.list(sessionId, dir),
        stat: (sessionId, p) => remoteFiles.stat(sessionId, p),
        readBytes: (sessionId, p, max) => remoteFiles.readBytes(sessionId, p, max),
        mkdir: (sessionId, p) => remoteFiles.mkdir(sessionId, p),
        rename: (sessionId, from, to) => remoteFiles.rename(sessionId, from, to),
        remove: (sessionId, p) => remoteFiles.remove(sessionId, p),
        folderSize: (sessionId, p) => folderSizes.get({ kind: "sftp", sessionId }, p),
      },
      comparisons: {
        start: (request) => directoryComparisons.start(request),
        summary: (id) => directoryComparisons.summary(id),
        page: (id, offset, limit) => directoryComparisons.page(id, offset, limit),
        cancel: (id) => directoryComparisons.cancel(id),
        release: (id) => directoryComparisons.release(id),
      },
      transfers: {
        enqueue: (request, agent) => enqueueCopy(request, agent),
        snapshots: () => transferQueue.snapshots(),
        endpointsOf: (jobId) => transferQueue.endpointsOf(jobId),
        pause: (jobId) => transferQueue.pause(jobId),
        resume: (jobId) => transferQueue.resume(jobId),
        cancel: (jobId) => transferQueue.cancel(jobId),
      },
      favorites: {
        list: () => favorites.listFavorites(),
        save: (input, secret) => favorites.saveFavorite(input, secret),
        remove: (id) => favorites.removeFavorite(id),
        reorder: (ids) => favorites.reorderFavorites(ids),
      },
      bookmarks: {
        list: () => bookmarks.listBookmarks(),
        add: (input) => bookmarks.addBookmark(input),
        rename: (id, label) => bookmarks.renameBookmark(id, label),
        remove: (id) => bookmarks.removeBookmark(id),
        reorder: (ids) => bookmarks.reorderBookmarks(ids),
        reassign: (id, favoriteId) => bookmarks.reassignBookmark(id, favoriteId),
      },
      panes: () => paneReports,
      userSessionVisible,
      local: {
        stat: async (p) => {
          try {
            return { isDir: (await stat(p)).isDirectory() };
          } catch {
            return null;
          }
        },
        stage: async (name, content) => {
          const problem = localPath.nameProblem(name);
          if (problem) throw new Error(`${name}: ${problem}`);
          const dir = await mkdtemp(join(tmpdir(), "crane-agent-"));
          await writeFile(join(dir, name), content, { encoding: "utf8", mode: 0o600 });
          return dir;
        },
        unstage: (dir) => rm(dir, { recursive: true, force: true }),
      },
      libraryChanged: () => broadcast(ipcContract.agent.onLibraryChanged),
    }),
});

let startError: string | undefined;
let sweepTimer: NodeJS.Timeout | null = null;

export function agentStatus(): AgentStatus {
  return agentHub.status({
    enabled: getPreferences().agentAccessEnabled,
    listening: socketServer.listening,
    ...(startError ? { error: startError } : {}),
  });
}

/** Start or stop the server to match the Agent access setting. */
export async function syncAgentAccess(): Promise<void> {
  const enabled = getPreferences().agentAccessEnabled;
  if (enabled && !socketServer.listening) {
    try {
      await socketServer.start();
      startError = undefined;
      sweepTimer ??= setInterval(() => agentHub.sweepIdle(), 60_000);
      sweepTimer.unref?.();
      if (appImagePath()) {
        await writeFile(appImageRelayPath(), appImageRelay(join(process.resourcesPath, "crane-mcp")));
        await chmod(appImageRelayPath(), 0o700);
      }
    } catch (err) {
      startError = err instanceof Error ? err.message : String(err);
      log("agent", `Agent access couldn't start: ${startError}`);
    }
  } else if (!enabled) {
    startError = undefined;
    prompter.cancelAll();
    await socketServer.stop();
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
  }
  statusChanged();
}

/** Quit: close the socket so the next launch finds no stale one. */
export function stopAgentAccess(): Promise<void> {
  prompter.cancelAll();
  return socketServer.stop();
}

export function agentSetup(): AgentSetup {
  const packaged = app.isPackaged;
  const relay = packaged ? process.resourcesPath : join(app.getAppPath(), "resources", "agent");
  // The packaged Mac and Linux apps ship a script that starts the relay; Windows
  // agents can only start a program, so there and in development Crane runs it as Node.
  const wrapped = packaged && !isWindows;
  const socketPath = agentSocketPath();
  return agentSetupFor({
    command: wrapped ? (appImagePath() ? appImageRelayPath() : join(relay, "crane-mcp")) : process.execPath,
    args: wrapped ? [] : [join(relay, "crane-mcp.cjs")],
    env: {
      ...(wrapped ? {} : { ELECTRON_RUN_AS_NODE: "1" }),
      ...(socketPath !== defaultSocketPath() ? { CRANE_AGENT_SOCKET: socketPath } : {}),
    },
    socketPath,
  });
}

export function registerAgentHandlers(): void {
  handle(ipcContract.agent.status, () => agentStatus());
  handle(ipcContract.agent.setup, () => agentSetup());
  handle(ipcContract.agent.prompts, () => prompter.open());
  handle(ipcContract.agent.respond, (requestId: unknown, answer: unknown) => {
    if (typeof requestId !== "string" || answer === null || typeof answer !== "object") return;
    const a = answer as Record<string, unknown>;
    if (a.kind === "approve" && (a.approval === "deny" || a.approval === "once" || a.approval === "agent")) {
      prompter.respond(requestId, { kind: "approve", approval: a.approval } satisfies AgentPromptAnswer);
    } else if (a.kind === "secret" && (typeof a.secret === "string" || a.secret === null)) {
      prompter.respond(requestId, { kind: "secret", secret: a.secret });
    }
  });
  handle(ipcContract.agent.disconnect, (agentId: unknown) => {
    if (typeof agentId === "string") agentHub.disconnect(agentId);
  });
  handle(ipcContract.agent.reportPanes, (reports: unknown) => {
    paneReports = validPaneReports(reports);
  });

  onSessionStatus((event) => agentHub.sessionStatusChanged(event.sessionId));
  onTransferSettled(() => agentHub.transferSettled());
  void syncAgentAccess();
}
