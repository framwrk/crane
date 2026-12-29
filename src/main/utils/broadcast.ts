import { BrowserWindow, type WebContents } from "electron";
import type { IpcEvent } from "@shared/ipc/ipc-definition";

/** Sends one event to one window's contents, with the payload its definition asks for. */
export function sendEvent<E extends IpcEvent>(contents: WebContents, event: E, ...payload: E["payload"]): void {
  contents.send(event.channel, ...payload);
}

export function broadcast<E extends IpcEvent>(event: E, ...payload: E["payload"]): void {
  for (const win of BrowserWindow.getAllWindows()) {
    try {
      if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
      sendEvent(win.webContents, event, ...payload);
    } catch {
      // A window can close after the checks. Delivery failures must not
      // interrupt transfers or prevent delivery to the remaining windows.
    }
  }
}
