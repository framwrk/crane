import type { UpdateInfo } from "@shared/update/update.types";

/**
 * Last update info broadcast to a window. A reopened window asks for it on
 * did-finish-load, because the renderer store does not survive a reload.
 */
let lastAvailable: UpdateInfo | null = null;

export function rememberAvailableUpdate(info: UpdateInfo): void {
  lastAvailable = info;
}

export function replayAvailableUpdate(allowAutomaticChecks: boolean, send: (info: UpdateInfo) => void): void {
  if (allowAutomaticChecks && lastAvailable) send(lastAvailable);
}
