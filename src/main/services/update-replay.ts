import type { UpdateInfo } from "@shared/update/update.types";

/**
 * Last update info broadcast to a window. A reopened window asks for it on
 * did-finish-load, because the renderer store does not survive a reload.
 */
let lastAvailable: UpdateInfo | null = null;

export interface ReplayPreferences {
  automaticallyCheckForUpdates: boolean;
  receivePrereleaseUpdates: boolean;
}

export function rememberAvailableUpdate(info: UpdateInfo): void {
  lastAvailable = info;
}

export function replayAvailableUpdate(preferences: ReplayPreferences, send: (info: UpdateInfo) => void): void {
  if (!preferences.automaticallyCheckForUpdates) return;
  if (!lastAvailable) return;
  if (lastAvailable.prerelease && !preferences.receivePrereleaseUpdates) {
    lastAvailable = null;
    return;
  }
  send(lastAvailable);
}
