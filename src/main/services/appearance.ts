import { AppearanceChannels, WindowChannels } from "@shared/ipc/ipc.constants";
import { BrowserWindow, nativeTheme, systemPreferences } from "electron";
import type { Preferences } from "@shared/prefs/prefs.types";

const FALLBACK_ACCENT = "0A84FFFF";
const ACCENT_NOTIFICATION = "AppleColorPreferencesChangedNotification";

/** Electron returns RRGGBBAA; fall back to the system blue if unavailable. */
export function getAccentColor(): string {
  try {
    return systemPreferences.getAccentColor();
  } catch {
    return FALLBACK_ACCENT;
  }
}

export function applyNativeTheme(appearance: Preferences["appearance"]): void {
  nativeTheme.themeSource = appearance;
}

export function broadcastWindowFocus(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  win.webContents.send(WindowChannels.focusChanged, win.isFocused());
}

export function broadcastAccentColor(): void {
  const accent = getAccentColor();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(AppearanceChannels.accentColor, accent);
  }
}

/** macOS has no Electron accent-color event; AppKit posts this notification. */
export function watchAccentColor(): () => void {
  try {
    const subscription = systemPreferences.subscribeNotification(ACCENT_NOTIFICATION, broadcastAccentColor);
    return () => systemPreferences.unsubscribeNotification(subscription);
  } catch {
    return () => {};
  }
}
