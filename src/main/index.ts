import { AppChannels, SettingsChannels, TerminalChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, Menu, app, ipcMain, session, shell } from "electron";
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
import { installCrashHandlers, log, logFilePath } from "./services/logger";
import { isAllowedExternalUrl, isAllowedNavigation } from "./utils/navigation-policy";
import { isQuitExitReady, quitAction, quitAfterTransfers, setQuitBypass, setQuitCleanup } from "./services/quit";
import { rememberAvailableUpdate, replayAvailableUpdate } from "./services/update-replay";
import { restoreWindowState, trackWindowState } from "./services/window-state";
import type { CommandId } from "@shared/keybindings/keybinding.types";
import type { IpcResult } from "@shared/ipc/ipc.types";
import { getPreferences } from "./services/prefs-store";
import { is } from "@electron-toolkit/utils";
import { join } from "path";
import { pathToFileURL } from "url";
import { registerIpcHandlers } from "./ipc/register";
import { startUpdateChecks } from "./services/update-checker";
import { terminalSessions } from "./ipc/terminal";
import { transferQueue } from "./ipc/transfer";
import { watchDevShortcuts } from "./services/dev-shortcuts";

app.setName("Crane");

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
    const remote = sessionManager.sessionCount();
    const transfers = transferQueue.activeCount();
    const editedFiles = editSessions.pendingCount();
    if (remote === 0 && transfers === 0 && editedFiles === 0) return;
    event.preventDefault();
    win.webContents.send(WindowChannels.confirmCloseRequest, { remote, transfers, editedFiles });
  });

  win.on("closed", () => {
    mainWindow = null;
    closeConfirmed = false;
    if (!quitting) void cleanupWork();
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

  const closeItem: Electron.MenuItemConstructorOptions = {
    label: "Disconnect from Server",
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
      submenu: [toggleTerminalItem, closeItem],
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

let cleanupRun: Promise<{ timedOut: boolean; remaining: number }> | null = null;

/** Cancel transfers, flush edit uploads, close terminals/edits and disconnect every server. */
function cleanupWork(): Promise<{ timedOut: boolean; remaining: number }> {
  cleanupRun ??= (async () => {
    const result = await transferQueue.shutdown();
    terminalSessions.closeAll();
    // A save that is still inside the debounce window must reach the server
    // before disconnect tears its channel down. Unsaved copies are retained.
    await editSessions.flushAll();
    sessionManager.disconnectAll();
    await editSessions.closeAll();
    if (result.timedOut) log("window close", `${result.remaining} transfer(s) still cleaning up after the timeout`);
    return result;
  })().finally(() => {
    cleanupRun = null;
  });
  return cleanupRun;
}

function handleWindow(channel: string, fn: () => void): void {
  ipcMain.handle(channel, (): IpcResult<void> => {
    // Reply before closing/removing the frame; scheduling keeps the renderer
    // promise from rejecting as its window goes away.
    setImmediate(fn);
    return { ok: true, value: undefined };
  });
}

function registerWindowHandlers(): void {
  handleWindow(WindowChannels.close, () => mainWindow?.close());
  handleWindow(WindowChannels.confirmClose, () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    closeConfirmed = true;
    mainWindow.close();
  });
  handleWindow(WindowChannels.confirmQuit, () => {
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

/** Bring a minimized or background window forward before asking about quitting. */
function sendQuitPrompt(remote: number, transfers: number, editedFiles: number): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send(WindowChannels.confirmQuitRequest, { remote, transfers, editedFiles });
}

app.on("before-quit", (event) => {
  const remote = sessionManager.sessionCount();
  const transfers = transferQueue.activeCount();
  const editedFiles = editSessions.pendingCount();
  const canPrompt =
    !!mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed();
  const action = quitAction({
    exitReady: isQuitExitReady(),
    cleanupStarted: quitting,
    quitConfirmed,
    hasWork: remote > 0 || transfers > 0 || editedFiles > 0,
    canPrompt,
  });

  if (action === "allow") return;
  event.preventDefault();
  if (action === "wait") return;
  if (action === "prompt") {
    sendQuitPrompt(remote, transfers, editedFiles);
    return;
  }

  stopWatchingKeybindings();
  quitting = true;
  void quitAfterTransfers();
});

app.on("will-quit", () => {
  stopWatchingAccent?.();
});

setQuitCleanup(cleanupWork);
// The update auto-quit has already shown its own countdown; a second dialog
// here would deadlock a headless quit.
setQuitBypass(() => {
  quitting = true;
});
