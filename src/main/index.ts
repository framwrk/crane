import { AppChannels, PaneChannels, SettingsChannels, TerminalChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, Menu, app, dialog, session, shell } from "electron";
import { CloseAndQuit, type GuardedWindow } from "./services/close-and-quit";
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
import { launchPendingInstaller, onInstallerOpen } from "./services/update-downloader";
import { rememberAvailableUpdate, replayAvailableUpdate } from "./services/update-replay";
import { restoreWindowState, trackWindowState } from "./services/window-state";
import type { CommandId } from "@shared/keybindings/keybinding.types";
import type { IpcCall } from "@shared/ipc/ipc-definition";
import { afterDelay } from "./services/cleanup";
import { closeAllTerminals } from "./ipc/terminal";
import { closeWindowRoute } from "./services/window-lifecycle";
import { getPreferences } from "./services/prefs-store";
import { initWhatsNew } from "./services/whats-new-state";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { is } from "@electron-toolkit/utils";
import { isWindows } from "@shared/platform/platform.utils";
import { join } from "path";
import { pathToFileURL } from "url";
import { registerIpcHandlers } from "./ipc/register";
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

// macOS opens an app once by itself. On Windows a second copy would share the
// first one's data, so it hands over to the first and exits.
const isOnlyCopy = !isWindows || !app.isPackaged || app.requestSingleInstanceLock();
if (!isOnlyCopy) app.exit(0);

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

const closeAndQuit = new CloseAndQuit({
  work: {
    counts: () => ({
      remote: sessionManager.sessionCount(),
      transfers: transferQueue.activeCount(),
      editedFiles: editSessions.pendingCount(),
      keptTransfers: transferQueue.suspendableCount(),
    }),
    seal: () => {
      transferQueue.beginShutdown();
      editSessions.beginShutdown();
    },
    unseal: () => {
      transferQueue.endShutdown();
      editSessions.endShutdown();
    },
    cancelTransfers: () => transferQueue.shutdown(),
    suspendTransfers: () => transferQueue.suspend(),
    closeEdits: () => editSessions.closeAll(),
    closeTerminals: () => closeAllTerminals(),
    disconnectAll: () => sessionManager.disconnectAll(),
  },
  closeQuits: isWindows,
  openWindow: () => createWindow(),
  stopWatching: () => {
    stopWatchingKeybindings();
    stopAllWatchers();
  },
  quit: () => app.quit(),
  after: afterDelay,
  soon: (fn) => void setImmediate(fn),
  log,
});

function bringForward(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function guardedWindow(win: BrowserWindow): GuardedWindow {
  return {
    canAnswer: () => !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed(),
    bringForward: () => bringForward(win),
    sendPrompt: (mode, request) => {
      win.webContents.send(mode === "quit" ? WindowChannels.confirmQuitRequest : WindowChannels.confirmCloseRequest, request);
    },
    askNative: async (copy) => {
      const result = await dialog.showMessageBox(win, {
        type: "warning",
        title: copy.title,
        message: copy.title,
        detail: copy.detail ? `${copy.body}\n\n${copy.detail}` : copy.body,
        buttons: [copy.confirm, "Cancel"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
      });
      return result.response === 0;
    },
    close: () => {
      if (!win.isDestroyed()) win.close();
    },
  };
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
  closeAndQuit.windowOpened(guardedWindow(win));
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

  win.on("close", (event) => closeAndQuit.windowClosing(event));
  win.on("closed", () => {
    mainWindow = null;
    closeAndQuit.windowClosed();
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

  const appMenu: Electron.MenuItemConstructorOptions[] = [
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
  ];

  // Windows has no app menu: Settings and Exit go in File, About in Help.
  const windowsFileItems: Electron.MenuItemConstructorOptions[] = [
    { type: "separator" },
    settingsItem,
    { type: "separator" },
    { role: "quit", label: "Exit" },
  ];

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isWindows ? [] : appMenu),
    {
      label: "File",
      submenu: [
        openLocalPaneItem,
        { type: "separator" },
        toggleTerminalItem,
        closeItem,
        ...(isWindows ? windowsFileItems : []),
      ],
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
        ...(isWindows ? [] : [{ role: "zoom" } satisfies Electron.MenuItemConstructorOptions]),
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
          label: isWindows ? "Show Log in File Explorer" : "Reveal Log in Finder",
          click: () => shell.showItemInFolder(logFilePath()),
        },
        {
          label: "Report an Issue…",
          click: () => void shell.openExternal("https://github.com/framwrk/crane/issues"),
        },
        ...(isWindows ? ([{ type: "separator" }, { role: "about" }] satisfies Electron.MenuItemConstructorOptions[]) : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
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
  handleWindow(ipcContract.window.acknowledgePrompt, (requestId) => closeAndQuit.promptAcknowledged(requestId));
  handleWindow(ipcContract.window.cancelPrompt, (requestId) => closeAndQuit.promptCanceled(requestId));
  handleWindow(ipcContract.window.confirmClose, (requestId) => closeAndQuit.promptConfirmed("close", requestId));
  handleWindow(ipcContract.window.confirmQuit, (requestId) => closeAndQuit.promptConfirmed("quit", requestId));
}

app.whenReady().then(() => {
  if (!isOnlyCopy) return;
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

  app.on("activate", () => closeAndQuit.activated());
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) bringForward(mainWindow);
  });
});

// On macOS Crane stays in the dock after its last window closes, and `activate`
// reopens one. Subscribing at all is what makes that happen: with no listener,
// Electron quits the app by default. On Windows closing the window already quits.
app.on("window-all-closed", () => {});

app.on("before-quit", (event) => closeAndQuit.quitRequested(event));

app.on("will-quit", () => {
  void stopAgentAccess();
  closeAndQuit.exiting();
  stopWatchingAccent?.();
  launchPendingInstaller();
});

onInstallerOpen(() => void closeAndQuit.updateReady());
