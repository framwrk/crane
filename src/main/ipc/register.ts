import * as localFs from "../services/local-fs";
import * as localOps from "../services/local-ops";
import { app, shell } from "electron";
import { downloadUpdate, installUpdate } from "../services/update-downloader";
import { handle, handleEnvelope } from "./handle";
import { markWhatsNewSeen, whatsNewPending } from "../services/whats-new-state";
import { stopAllWatchers, watchDir } from "../services/local-watch";
import type { IpcResult } from "@shared/ipc/ipc.types";
import type { UpdateInfo } from "@shared/update/update.types";
import { broadcast } from "../utils/broadcast";
import { checkForUpdate } from "../services/update-checker";
import { databasePath } from "../services/database";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { isAbsolute } from "path";
import { isAllowedExternalUrl } from "../utils/navigation-policy";
import { isWindows } from "@shared/platform/platform.utils";
import { logFilePath } from "../services/logger";
import { popupContextMenu } from "../services/context-menu";
import { registerAgentHandlers } from "./agent";
import { registerBookmarkHandlers } from "./bookmark";
import { registerComparisonHandlers } from "./comparison";
import { registerFavoriteHandlers } from "./favorite";
import { registerKeybindingHandlers } from "./keybindings";
import { registerPrefHandlers } from "./prefs";
import { registerSftpHandlers } from "./sftp";
import { registerTerminalHandlers } from "./terminal";
import { registerTransferHandlers } from "./transfer";
import { registerTransferRecoveryHandlers } from "./transfer-recovery";

export function registerIpcHandlers(): void {
  handle(ipcContract.fs.list, localFs.listDir);
  handle(ipcContract.fs.homeDir, localFs.homeDir);
  handle(ipcContract.fs.knownFolders, () => localFs.knownFolders(isWindows ? (name) => app.getPath(name) : undefined));
  handle(ipcContract.fs.volumes, localFs.volumes);
  handle(ipcContract.fs.eject, localOps.ejectVolume);
  handle(ipcContract.fs.mkdirUnique, localOps.mkdirUnique);
  handle(ipcContract.fs.rename, localOps.rename);
  handle(ipcContract.fs.trash, localOps.trash);
  handle(ipcContract.fs.move, localOps.moveMany);
  handle(ipcContract.fs.reveal, localOps.revealInFinder);
  handle(ipcContract.fs.open, localOps.openWithDefault);
  handle(ipcContract.fs.watch, (owner: unknown, path: unknown) => {
    if (owner !== "left" && owner !== "right") throw new Error("Unknown pane for watch");
    if (path !== null && (typeof path !== "string" || !isAbsolute(path))) {
      throw new Error("Watch path must be absolute");
    }
    return watchDir(owner, path, (changed, closed) =>
      broadcast(ipcContract.fs.onChanged, closed ? { path: changed, closed: true } : { path: changed }),
    );
  });
  handle(ipcContract.fs.readPreview, async (p: string, maxBytes: number) => {
    const entry = await localFs.statEntry(p);
    const buf = await localFs.readBytes(p, maxBytes);
    return {
      base64: buf.toString("base64"),
      totalSize: entry.size,
      truncated: buf.length < entry.size,
    };
  });

  registerSftpHandlers();
  registerFavoriteHandlers();
  registerBookmarkHandlers();
  registerTransferHandlers();
  registerTransferRecoveryHandlers();
  registerComparisonHandlers();
  registerPrefHandlers();
  registerKeybindingHandlers();
  registerTerminalHandlers();
  registerAgentHandlers();

  // Watchers belong to the window that asked for them; a reload or crash
  // must not leave one watching a folder nobody displays. DevTools and other
  // helper contents share the process but never own a pane's watcher.
  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() !== "window") return;
    contents.once("destroyed", stopAllWatchers);
  });

  handle(ipcContract.app.info, () => ({
    version: app.getVersion(),
    electron: process.versions.electron ?? "",
    systemVersion: process.getSystemVersion(),
    arch: process.arch,
  }));
  handle(ipcContract.app.checkForUpdate, () => checkForUpdate());
  handle(ipcContract.app.downloadUpdate, (info: UpdateInfo) => downloadUpdate(info));
  handle(ipcContract.app.installUpdate, (version: unknown) => installUpdate(version));
  handle(ipcContract.app.openExternal, (url: string) => {
    if (!isAllowedExternalUrl(url)) throw new Error("Only http(s) URLs can be opened");
    return shell.openExternal(url);
  });
  handle(ipcContract.app.revealLog, () => shell.showItemInFolder(logFilePath()));
  handle(ipcContract.app.databasePath, () => databasePath());
  handle(ipcContract.app.whatsNewPending, () => whatsNewPending());
  handle(ipcContract.app.whatsNewSeen, () => markWhatsNewSeen());

  // Context menu needs the sender to anchor the popup, and its errors carry their own code.
  handleEnvelope(ipcContract.ui.contextMenu, async (event, items): Promise<IpcResult<string | null>> => {
    try {
      const value = await popupContextMenu(event, items);
      return { ok: true, value };
    } catch (err) {
      return { ok: false, error: { code: "EMENU", message: (err as Error).message } };
    }
  });
}
