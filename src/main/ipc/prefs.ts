import { AppearanceChannels, PrefChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, ipcMain } from "electron";
import { applyNativeTheme, applyWindowMaterial, getAccentColor } from "../services/appearance";
import { getPreferences, setPreferences } from "../services/prefs-store";
import type { IpcResult } from "@shared/ipc/ipc.types";
import type { Preferences } from "@shared/prefs/prefs.types";
import { speedLimitBytesPerSecond } from "@shared/prefs/prefs.utils";
import { transferRateLimiter } from "../services/transfer/transfer-rate-limiter";

function handle<Args extends unknown[], T>(channel: string, fn: (...args: Args) => T | Promise<T>): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
    try {
      return { ok: true, value: await fn(...(args as Args)) };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return { ok: false, error: { code: e.code ?? "EUNKNOWN", message: e.message ?? String(err) } };
    }
  });
}

export function registerPrefHandlers(): void {
  handle(PrefChannels.get, () => getPreferences());
  handle(PrefChannels.set, (patch: Partial<Preferences>) => {
    const before = getPreferences();
    const next = setPreferences(patch);
    if (before.speedLimitEnabled !== next.speedLimitEnabled || before.speedLimitMBps !== next.speedLimitMBps) {
      transferRateLimiter.setRate(speedLimitBytesPerSecond(next));
    }
    applyNativeTheme(next.appearance);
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
