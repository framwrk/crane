import { AppearanceChannels, PrefChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, ipcMain } from "electron";
import { applyNativeTheme, applyWindowMaterial, getAccentColor } from "../services/appearance";
import { getPreferences, setPreferences } from "../services/prefs-store";
import type { IpcResult } from "@shared/ipc/ipc.types";
import type { Preferences } from "@shared/prefs/prefs.types";
import { handle } from "./handle";
import { syncAgentAccess } from "./agent";
import { syncSpeedLimit } from "../services/transfer/speed-limit-sync";
import { transferRateLimiter } from "../services/transfer/transfer-rate-limiter";

export function registerPrefHandlers(): void {
  handle(PrefChannels.get, () => getPreferences());
  handle(PrefChannels.set, (patch: Partial<Preferences>) => {
    const before = getPreferences();
    const next = setPreferences(patch);
    syncSpeedLimit(before, next, transferRateLimiter);
    applyNativeTheme(next.appearance);
    if (before.agentAccessEnabled !== next.agentAccessEnabled || before.agentAccessLevel !== next.agentAccessLevel) {
      void syncAgentAccess();
    }
    for (const win of BrowserWindow.getAllWindows()) {
      applyWindowMaterial(win, next);
      win.webContents.send(PrefChannels.changed, next);
    }
    return next;
  });
  handle(AppearanceChannels.getAccentColor, () => getAccentColor());
  ipcMain.handle(WindowChannels.isFocused, (event): IpcResult<boolean> => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return { ok: true, value: win?.isFocused() ?? true };
  });
}
