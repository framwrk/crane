import { applyNativeTheme, applyWindowMaterial, getAccentColor } from "../services/appearance";
import { getPreferences, setPreferences } from "../services/prefs-store";
import { handle, handleEnvelope } from "./handle";
import { BrowserWindow } from "electron";
import type { Preferences } from "@shared/prefs/prefs.types";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { sendEvent } from "../utils/broadcast";
import { syncAgentAccess } from "./agent";
import { syncSpeedLimit } from "../services/transfer/speed-limit-sync";
import { transferRateLimiter } from "../services/transfer/transfer-rate-limiter";

export function registerPrefHandlers(): void {
  handle(ipcContract.prefs.get, () => getPreferences());
  handle(ipcContract.prefs.set, (patch: Partial<Preferences>) => {
    const before = getPreferences();
    const next = setPreferences(patch);
    syncSpeedLimit(before, next, transferRateLimiter);
    applyNativeTheme(next.appearance);
    if (before.agentAccessEnabled !== next.agentAccessEnabled || before.agentAccessLevel !== next.agentAccessLevel) {
      void syncAgentAccess();
    }
    for (const win of BrowserWindow.getAllWindows()) {
      applyWindowMaterial(win, next);
      sendEvent(win.webContents, ipcContract.prefs.onChange, next);
    }
    return next;
  });
  handle(ipcContract.appearance.accentColor, () => getAccentColor());
  handleEnvelope(ipcContract.window.isFocused, (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return { ok: true, value: win?.isFocused() ?? true };
  });
}
