import type { IpcResult } from "@shared/ipc/ipc.types";
import { ipcMain } from "electron";

/**
 * Every handler returns an IpcResult envelope instead of throwing, so the
 * renderer gets a clean { code, message } rather than Electron's
 * "Error invoking remote method" wrapper. The preload unwraps it.
 */
export function handle<Args extends unknown[], T>(channel: string, fn: (...args: Args) => T | Promise<T>): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
    try {
      const value = await fn(...(args as Args));
      return { ok: true, value };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return {
        ok: false,
        error: { code: e?.code ?? "EUNKNOWN", message: e?.message ?? String(err) },
      };
    }
  });
}
