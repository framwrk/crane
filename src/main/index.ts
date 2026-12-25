import * as closePrompt from "./services/close-prompt-state";
import { AppChannels, PaneChannels, SettingsChannels, TerminalChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, Menu, app, dialog, session, shell } from "electron";
import { activationAction, closeWindowRoute } from "./services/window-lifecycle";
import {
  applyNativeTheme,
  applyWindowMaterial,
  broadcastWindowFocus,
  refreshAccentColor,
  watchAccentColor,
} from "./services/appearance";
import { closeWindowAccelerator, toAccelerator } from "@shared/keybindings/keybinding.utils";
import { editSessions, sessionManager } from "./ipc/sftp";
import {
  getKeybindingsState,
  isKeybindingRecording,
  loadKeybindings,
  onKeybindingRecordingChange,
  onKeybindingsChange,
  setKeybindingRecording,
  stopWatchingKeybindings,
  watchKeybindings,
} from "./services/keybindings-store";
import { handleEnvelope, handleSend } from "./ipc/handle";
import { installCrashHandlers, log, logFilePath } from "./services/logger";
import { isAllowedExternalUrl, isAllowedNavigation } from "./utils/navigation-policy";
import { isQuitExitReady, quitAction, quitAfterTransfers, setQuitBypass, setQuitCleanup } from "./services/quit";
import { rememberAvailableUpdate, replayAvailableUpdate } from "./services/update-replay";
import { restoreWindowState, trackWindowState } from "./services/window-state";
import type { ClosePromptCounts } from "@shared/ipc/ipc-api.types";
import type { ClosePromptMode } from "@shared/window/close-prompt";
import type { CommandId } from "@shared/keybindings/keybinding.types";
import type { IpcCall } from "@shared/ipc/ipc-definition";
import { closeAllTerminals } from "./ipc/terminal";
import { closePromptCopy } from "@shared/window/close-prompt";
import { getPreferences } from "./services/prefs-store";
import { initWhatsNew } from "./services/whats-new-state";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { is } from "@electron-toolkit/utils";
import { join } from "path";
import { pathToFileURL } from "url";
import { randomUUID } from "crypto";
import { registerIpcHandlers } from "./ipc/register";
import { runCleanup } from "./services/cleanup";
import { startUpdateChecks } from "./services/update-checker";
import { stopAgentAccess } from "./ipc/agent";
import { stopAllWatchers } from "./services/local-watch";
import { transferQueue } from "./ipc/transfer";
import { watchDevShortcuts } from "./services/dev-shortcuts";

// The UI suites set CRANE_TEST_ISOLATION so a test run keeps its log and its
// safeStorage Keychain key ("<name> Safe Storage") apart from the installed app.
const testIsolation = process.env["CRANE_TEST_ISOLATION"] === "1";
app.setName(testIsolation ? "Crane Test" : "Crane");
if (testIsolation) app.setAppLogsPath(join(app.getPath("userData"), "logs"));

function guardWindowNavigation(win: BrowserWindow, entryFile: string): void {
  const devOrigin = is.dev ? process.env["ELECTRON_RENDERER_URL"] : undefined;
  const policy = { devOrigin, entryFileUrl: pathToFileURL(entryFile).href };

  win.webContents.on("will-navigate", (event) => {
    if (!isAllowedNavigation(event.url, policy)) event.preventDefault();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
}

let mainWindow: BrowserWindow | null = null;
let stopWatchingAccent: (() => void) | null = null;
let closeConfirmed = false;
let quitConfirmed = false;
let quitting = false;
let activationPending = false;
const prompts = new closePrompt.ClosePromptState();
let closePromptTimer: NodeJS.Timeout | null = null;
let quitPromptTimer: NodeJS.Timeout | null = null;
let nativePromptOpen = false;

const PROMPT_ACK_TIMEOUT_MS = 2_000;

function liveCounts(): ClosePromptCounts {
  return {
    remote: sessionManager.sessionCount(),
    transfers: transferQueue.activeCount(),
    editedFiles: editSessions.pendingCount(),
    keptTransfers: transferQueue.suspendableCount(),
  };
}

/** Seal transfer admission and edit uploads before cleanup starts. */
function beginShutdown(): void {
  transferQueue.beginShutdown();
  editSessions.beginShutdown();
}

function bringWindowForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function clearClosePrompt(): void {
  if (closePromptTimer) clearTimeout(closePromptTimer);
  closePromptTimer = null;
  prompts.clearClose();
}

function clearQuitPrompt(): void {
  if (quitPromptTimer) clearTimeout(quitPromptTimer);
  quitPromptTimer = null;
  prompts.clearQuit();
}

function beginClosePrompt(win: BrowserWindow, counts: ClosePromptCounts): void {
  const requestId = randomUUID();
  // Quit stays dominant: a close request while the quit dialog is pending is
  // ignored, so its acknowledgement cannot be orphaned by Cancel.
  if (!prompts.request("close", requestId)) return;
  if (closePromptTimer) clearTimeout(closePromptTimer);
  win.webContents.send(WindowChannels.confirmCloseRequest, { ...counts, requestId });
  closePromptTimer = setTimeout(() => {
    closePromptTimer = null;
    void showNativePrompt("close", requestId);
  }, PROMPT_ACK_TIMEOUT_MS);
  closePromptTimer.unref?.();
}

function beginQuitPrompt(counts: ClosePromptCounts): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  const requestId = randomUUID();
  clearClosePrompt();
  prompts.request("quit", requestId);
  if (quitPromptTimer) clearTimeout(quitPromptTimer);
  bringWindowForward(mainWindow);
  mainWindow.webContents.send(WindowChannels.confirmQuitRequest, { ...counts, requestId });
  quitPromptTimer = setTimeout(() => {
    quitPromptTimer = null;
    void showNativePrompt("quit", requestId);
  }, PROMPT_ACK_TIMEOUT_MS);
  quitPromptTimer.unref?.();
}

async function showNativePrompt(mode: ClosePromptMode, requestId: string): Promise<void> {
  if (mode === "close" ? prompts.closeId !== requestId : prompts.quitId !== requestId) return;
  if (mode === "close") clearClosePrompt();
  else clearQuitPrompt();
  if (nativePromptOpen) return;

  const win = mainWindow;
  const counts = liveCounts();
  const hasWork = counts.remote > 0 || counts.transfers > 0 || counts.editedFiles > 0;
  const finish = (): void => {
    beginShutdown();
    if (mode === "close") {
      closeConfirmed = true;
      if (win && !win.isDestroyed()) win.close();
    } else {
      quitConfirmed = true;
      app.quit();
    }
  };

  if (!hasWork) {
    finish();
    return;
  }
  if (!win || win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isCrashed()) {
    finish();
    return;
  }

  const copy = closePromptCopy({ ...counts, mode });
  nativePromptOpen = true;
  bringWindowForward(win);
  try {
    const options: Electron.MessageBoxOptions = {
      type: "warning",
      title: copy.title,
      message: copy.title,
      detail: copy.detail ? `${copy.body}\n\n${copy.detail}` : copy.body,
      buttons: [copy.confirm, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    };
    const result = await dialog.showMessageBox(win, options);
    if (result.response === 0) finish();
  } catch (err) {
    log("window close", `native prompt failed: ${(err as Error).message}`);
    finish();
  } finally {
    nativePromptOpen = false;
  }
}

function createWindow(): void {
  const entryFile = join(__dirname, "../renderer/index.html");
  const restored = restoreWindowState();
  const win = new BrowserWindow({
    ...restored.bounds,
    minWidth: 820,
    minHeight: 480,
    show: false,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 20, y: 20 },
    vibrancy: "sidebar",
    visualEffectState: "followWindow",
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  mainWindow = win;
  applyWindowMaterial(win, getPreferences());

  trackWindowState(win);

  win.on("blur", () => {
    setKeybindingRecording(false);
    broadcastWindowFocus(win);
  });
  win.on("focus", () => {
    broadcastWindowFocus(win);
    refreshAccentColor();
  });
  win.webContents.on("did-start-loading", () => setKeybindingRecording(false));
  win.webContents.on("did-finish-load", () => {
    broadcastWindowFocus(win);
    refreshAccentColor();
    replayAvailableUpdate(getPreferences(), (info) => {
      win.webContents.send(AppChannels.updateAvailable, info);
    });
  });

  win.on("ready-to-show", () => {
    if (restored.maximized) win.maximize();
    win.show();
  });

  // One guard for ⌘W, Window → Close Window and the red traffic-light button.
  // Confirmation is skipped when the app is already quitting or the renderer
  // cannot answer; a dead renderer must never trap the window open.
  win.on("close", (event) => {
    if (quitting || closeConfirmed || win.webContents.isDestroyed() || win.webContents.isCrashed()) return;
    const counts = liveCounts();
    if (counts.remote === 0 && counts.transfers === 0 && counts.editedFiles === 0) return;
    event.preventDefault();
    beginClosePrompt(win, counts);
  });

  win.on("closed", () => {
    mainWindow = null;
    closeConfirmed = false;
    clearClosePrompt();
    clearQuitPrompt();
    if (!quitting) void cleanupWork("close");
  });

  guardWindowNavigation(win, entryFile);

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(entryFile);
  }
}

function menuAccelerator(id: CommandId): string | undefined {
  if (isKeybindingRecording()) return undefined;
  const key = getKeybindingsState().effective[id];
  return key ? toAccelerator(key) : undefined;
}

/** Reported by the renderer; drives File menu availability and the ⌘W label. */
let menuState = { canOpenLocalPane: true, closeLocalPane: false };

function setMenuState(next: { canOpenLocalPane: boolean; closeLocalPane: boolean }): void {
  if (next.canOpenLocalPane === menuState.canOpenLocalPane && next.closeLocalPane === menuState.closeLocalPane) return;
  menuState = next;
  buildMenu();
}

function buildMenu(): void {
  // ⌘, lives on a menu item rather than a renderer key handler: menu
  // accelerators fire from any window and any focus, and it now opens the
  // in-app Settings modal over the main window.
  const settingsItem: Electron.MenuItemConstructorOptions = {
    label: "Settings…",
    accelerator: menuAccelerator("panels.settings"),
    click: () => {
      mainWindow?.webContents.send(SettingsChannels.openRequest);
    },
  };

  const toggleTerminalItem: Electron.MenuItemConstructorOptions = {
    label: "Toggle Terminal",
    accelerator: menuAccelerator("panels.toggleTerminal"),
    click: () => {
      const focused = BrowserWindow.getFocusedWindow();
      if (!focused || focused !== mainWindow) return;
      focused.webContents.send(TerminalChannels.toggleRequest);
    },
  };

  const openLocalPaneItem: Electron.MenuItemConstructorOptions = {
    label: "Open New Local Pane",
    accelerator: menuAccelerator("panels.openLocalPane"),
    enabled: menuState.canOpenLocalPane,
    click: () => {
      const focused = BrowserWindow.getFocusedWindow();
      if (!focused || focused !== mainWindow) return;
      focused.webContents.send(PaneChannels.openLocalRequest);
    },
  };

  const closeItem: Electron.MenuItemConstructorOptions = {
    label: menuState.closeLocalPane ? "Close Local Pane" : "Disconnect from Server",
    accelerator: menuAccelerator("panels.closeRemotePane"),
    click: (_item, _window, event) => {
      const focused = BrowserWindow.getFocusedWindow();
      if (!focused || focused !== mainWindow) return;
      const ownsCloseKey = getKeybindingsState().effective["panels.closeRemotePane"] === "cmd+w";
      focused.webContents.send(WindowChannels.closeRequest, {
        triggeredByAccelerator: event.triggeredByAccelerator === true,
        ownsCloseKey,
      });
    },
  };

  const devViewItems: Electron.MenuItemConstructorOptions[] = is.dev
    ? [{ role: "forceReload" }, { role: "toggleDevTools" }, { type: "separator" }]
    : [];

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        settingsItem,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "File",
      submenu: [openLocalPaneItem, { type: "separator" }, toggleTerminalItem, closeItem],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [...devViewItems, { role: "togglefullscreen" }],
    },
    {
      label: "Window",
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        { type: "separator" },
        {
          label: "Close Window",
          // ⌘W belongs to Disconnect from Server by default; this fixed
          // fallback takes it only when no registry command owns it.
          accelerator: closeWindowAccelerator(getKeybindingsState().effective, isKeybindingRecording()),
          click: (_item, _window, event) => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const route = closeWindowRoute({
              triggeredByAccelerator: event.triggeredByAccelerator === true,
              rendererCrashed: mainWindow.webContents.isDestroyed() || mainWindow.webContents.isCrashed(),
            });
            if (route === "renderer") mainWindow.webContents.send(WindowChannels.closeWindowRequest);
            else mainWindow.close();
          },
        },
      ],
    },
    {
      role: "help",
      submenu: [
        {
          label: "Reveal Log in Finder",
          click: () => shell.showItemInFolder(logFilePath()),
        },
        {
          label: "Report an Issue…",
          click: () => void shell.openExternal("https://github.com/framwrk/crane/issues"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let cleanupRun: Promise<{ timedOut: boolean; remaining: number; editsTimedOut: boolean }> | null = null;

/**
 * Stop transfers, recover edits, close terminals and disconnect every server.
 * Closing the window cancels transfers as it always has. Quit instead suspends
 * the ones recorded for recovery: their streams stop and settle before any
 * session disconnects, their record is saved as suspended, and only then is
 * their staging removed (bounded by the queue's shutdown timeout). Transfers
 * that cannot be recovered are cancelled and cleaned up as before. A quit that
 * arrives while a window-close pass runs shares that pass.
 */
function cleanupWork(mode: "close" | "quit"): Promise<{ timedOut: boolean; remaining: number; editsTimedOut: boolean }> {
  // Seal both queues before any cleanup await: a save debounce or transfer
  // enqueue racing the confirmation must not start work during the pass.
  beginShutdown();
  cleanupRun ??= runCleanup({
    shutdownTransfers: async () => {
      if (mode === "close") return transferQueue.shutdown();
      const result = await transferQueue.suspend();
      if (result.suspended > 0) log("quit", `${result.suspended} transfer(s) kept for the next launch`);
      return result;
    },
    closeTerminals: () => closeAllTerminals(),
    pendingEdits: () => editSessions.pendingCount(),
    closeEdits: () => editSessions.closeAll(),
    disconnectAll: () => sessionManager.disconnectAll(),
    log,
  }).finally(() => {
    cleanupRun = null;
    // A window close leaves the process alive. Reopen the queues only after
    // cleanup settled, when no old disconnect pass can tear down new work.
    // Quit keeps both sealed until the process exits.
    if (!quitting) {
      transferQueue.endShutdown();
      editSessions.endShutdown();
    }
  });
  return cleanupRun;
}

function handleWindow<Args extends unknown[]>(call: IpcCall<Args, void>, fn: (...args: Args) => void): void {
  handleEnvelope(call, (_event, ...args) => {
    // Reply before closing/removing the frame; scheduling keeps the renderer
    // promise from rejecting as its window goes away.
    setImmediate(() => fn(...args));
    return { ok: true, value: undefined };
  });
}

function registerWindowHandlers(): void {
  handleSend(ipcContract.ui.setMenuState, (state: unknown) => {
    if (state === null || typeof state !== "object") return;
    const next = state as { canOpenLocalPane?: unknown; closeLocalPane?: unknown };
    if (typeof next.canOpenLocalPane !== "boolean" || typeof next.closeLocalPane !== "boolean") return;
    setMenuState({ canOpenLocalPane: next.canOpenLocalPane, closeLocalPane: next.closeLocalPane });
  });
  handleWindow(ipcContract.window.close, () => mainWindow?.close());
  handleWindow(ipcContract.window.acknowledgePrompt, (requestId: string) => {
    if (requestId === prompts.closeId && closePromptTimer) {
      clearTimeout(closePromptTimer);
      closePromptTimer = null;
    }
    if (requestId === prompts.quitId && quitPromptTimer) {
      clearTimeout(quitPromptTimer);
      quitPromptTimer = null;
    }
  });
  handleWindow(ipcContract.window.cancelPrompt, (requestId: string) => {
    if (prompts.cancel(requestId)) {
      clearClosePrompt();
      clearQuitPrompt();
    }
  });
  handleWindow(ipcContract.window.confirmClose, (requestId: string) => {
    if (requestId !== prompts.closeId || !mainWindow || mainWindow.isDestroyed()) return;
    clearClosePrompt();
    beginShutdown();
    closeConfirmed = true;
    mainWindow.close();
  });
  handleWindow(ipcContract.window.confirmQuit, (requestId: string) => {
    if (requestId !== prompts.quitId) return;
    clearQuitPrompt();
    beginShutdown();
    quitConfirmed = true;
    app.quit();
  });
}

app.whenReady().then(() => {
  installCrashHandlers();
  log("app start", app.getVersion());

  app.setAboutPanelOptions({
    applicationName: "Crane",
    applicationVersion: app.getVersion(),
    copyright: "Copyright © 2026 Framwrk",
  });

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === "clipboard-sanitized-write");
  });

  app.on("browser-window-created", (_, window) => {
    watchDevShortcuts(window);
  });

  loadKeybindings();
  initWhatsNew(app.getVersion());
  registerIpcHandlers();
  registerWindowHandlers();
  applyNativeTheme(getPreferences().appearance);
  stopWatchingAccent = watchAccentColor();
  onKeybindingsChange(() => buildMenu());
  onKeybindingRecordingChange(() => buildMenu());
  buildMenu();
  watchKeybindings();
  createWindow();

  startUpdateChecks((info) => {
    rememberAvailableUpdate(info);
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(AppChannels.updateAvailable, info);
    }
  });

  app.on("activate", () => {
    const action = activationAction({
      quitting,
      cleanupPending: cleanupRun !== null,
      windowCount: BrowserWindow.getAllWindows().length,
    });
    if (action === "create") {
      createWindow();
      return;
    }
    if (action !== "defer" || activationPending || !cleanupRun) return;

    // Do not rebuild a window until the old one's disconnect pass settles, or
    // the delayed disconnectAll would tear down the new window's sessions.
    activationPending = true;
    const pendingCleanup = cleanupRun;
    void pendingCleanup.finally(() => {
      activationPending = false;
      if (quitting || BrowserWindow.getAllWindows().length > 0) return;
      createWindow();
    });
  });
});

// Crane stays in the dock after its last window closes, and `activate` reopens
// one. Subscribing at all is what makes that happen: with no listener, Electron
// quits the app by default.
app.on("window-all-closed", () => {});

app.on("before-quit", (event) => {
  const counts = liveCounts();
  const hasWork = counts.remote > 0 || counts.transfers > 0 || counts.editedFiles > 0;
  const canPrompt =
    !!mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed();
  const action = quitAction({
    exitReady: isQuitExitReady(),
    cleanupStarted: quitting,
    quitConfirmed,
    hasWork,
    canPrompt,
  });

  if (action === "allow") return;
  event.preventDefault();
  if (action === "wait") return;
  if (action === "prompt") {
    if (!prompts.quitId) beginQuitPrompt(counts);
    return;
  }

  stopWatchingKeybindings();
  stopAllWatchers();
  beginShutdown();
  quitting = true;
  void quitAfterTransfers();
});

app.on("will-quit", () => {
  void stopAgentAccess();
  clearClosePrompt();
  clearQuitPrompt();
  stopWatchingAccent?.();
});

setQuitCleanup(() => cleanupWork("quit"));
// The update auto-quit has already shown its own countdown; a second dialog
// here would deadlock a headless quit.
setQuitBypass(() => {
  quitting = true;
  beginShutdown();
  clearClosePrompt();
  clearQuitPrompt();
});
