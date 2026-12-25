import type { IpcCall, IpcEnvelopeCall, IpcSend } from "@shared/ipc/ipc-definition";
import { type IpcMainInvokeEvent, ipcMain } from "electron";
import type { IpcResult } from "@shared/ipc/ipc.types";

/**
 * Every handler returns an IpcResult envelope instead of throwing, so the
 * renderer gets a clean { code, message } rather than Electron's
 * "Error invoking remote method" wrapper. The preload unwraps it.
 *
 * The definition fixes the handler's arguments and result. A handler that
 * checks its input can still take its arguments as `unknown`.
 */
export function handle<C extends IpcCall | IpcEnvelopeCall>(
  call: C,
  fn: (...args: C["args"]) => C["result"] | Promise<C["result"]>,
): void {
  ipcMain.handle(call.channel, async (_event, ...args): Promise<IpcResult<unknown>> => {
    try {
      const value = await fn(...(args as C["args"]));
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

/** For the few handlers that need the sender or build the envelope themselves; they must not throw. */
export function handleEnvelope<C extends IpcCall | IpcEnvelopeCall>(
  call: C,
  fn: (event: IpcMainInvokeEvent, ...args: C["args"]) => IpcResult<C["result"]> | Promise<IpcResult<C["result"]>>,
): void {
  ipcMain.handle(call.channel, (event, ...args) => fn(event, ...(args as C["args"])));
}

/** Handles a message the renderer sends without waiting for an answer. */
export function handleSend<S extends IpcSend>(send: S, fn: (...args: S["args"]) => void): void {
  ipcMain.on(send.channel, (_event, ...args) => fn(...(args as S["args"])));
}
