import { BrowserWindow, nativeTheme, systemPreferences } from "electron";
import { type GlassMaterial, glassMapping } from "@shared/appearance/glass.utils";
import type { Preferences } from "@shared/prefs/prefs.types";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { sendEvent } from "../utils/broadcast";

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
const windowMaterials = new WeakMap<BrowserWindow, GlassMaterial>();

/**
 * Native glass is discrete; only swap materials when the committed Color
 * value crosses from sidebar to menu. Glass-off keeps the material running
 * under the opaque CSS, so this does not call setVibrancy(null).
 */
export function applyWindowMaterial(win: BrowserWindow, prefs: Pick<Preferences, "glassColor">): void {
  const material = glassMapping({ theme: "dark", color: prefs.glassColor }).material;
  if (windowMaterials.get(win) === material) return;
  win.setVibrancy(material);
  windowMaterials.set(win, material);
}

export function broadcastWindowFocus(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  sendEvent(win.webContents, ipcContract.window.onFocusChange, win.isFocused());
}

export function broadcastAccentColor(accent = getAccentColor()): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) sendEvent(win.webContents, ipcContract.appearance.onAccentColorChange, accent);
  }
}

let lastAccent: string | null = null;

/** Re-read the accent and notify windows only when it changed. */
export function refreshAccentColor(): void {
  const next = getAccentColor();
  if (next === lastAccent) return;
  lastAccent = next;
  broadcastAccentColor(next);
}

/**
 * macOS has no Electron accent-color event. AppKit posts this notification;
 * window focus also re-reads the preference because the notification is not
 * delivered reliably on every release.
 */
export function watchAccentColor(): () => void {
  try {
    const subscription = systemPreferences.subscribeNotification(ACCENT_NOTIFICATION, refreshAccentColor);
    return () => systemPreferences.unsubscribeNotification(subscription);
  } catch {
    return () => {};
  }
}
