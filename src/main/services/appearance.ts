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

export function broadcastAccentColor(accent = getAccentColor()): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(AppearanceChannels.accentColor, accent);
  }
}

/**
 * macOS has no Electron accent-color event. AppKit posts a notification, but
 * it is not delivered reliably on every release, so also poll the preference
 * and broadcast only when the value changes.
 */
export function watchAccentColor(): () => void {
  let last = getAccentColor();
  const broadcast = (): void => {
    const next = getAccentColor();
    if (next === last) return;
    last = next;
    broadcastAccentColor(next);
  };
  let subscription: number | null = null;
  try {
    subscription = systemPreferences.subscribeNotification(ACCENT_NOTIFICATION, broadcast);
  } catch {
    // The poll below still keeps the accent in sync.
  }
  const timer = setInterval(broadcast, 1000);
  return () => {
    clearInterval(timer);
    if (subscription) systemPreferences.unsubscribeNotification(subscription);
  };
}
