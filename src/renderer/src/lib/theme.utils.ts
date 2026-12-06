import {
  SETTINGS_ACCENT_SURFACES,
  accentForTheme,
  accentIconFor,
  accentSelectionFor,
  accentTextFor,
  normalizeAccent,
} from "@shared/appearance/appearance.utils";
import type { Appearance } from "@shared/prefs/prefs.types";

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const FALLBACK_ACCENT = "#0A84FF";
let appearance: Appearance = "system";
let accent = FALLBACK_ACCENT;

function apply(): void {
  const dark = appearance === "dark" || (appearance === "system" && darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
  applyAccent(accent);
}

function applyAccent(value: string): void {
  accent = normalizeAccent(value) ?? FALLBACK_ACCENT;
  const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
  const themedAccent = accentForTheme(accent, theme);
  const root = document.documentElement;
  root.style.setProperty("--accent", themedAccent);
  root.style.setProperty("--accent-icon", theme === "light" ? accentIconFor(themedAccent, "#EBEBEB") : themedAccent);
  root.style.setProperty("--accent-text", accentTextFor(themedAccent, SETTINGS_ACCENT_SURFACES[theme].track, theme));
  root.style.setProperty("--accent-selection", accentSelectionFor(themedAccent, theme));
}

function applyWindowFocus(focused: boolean): void {
  document.documentElement.toggleAttribute("data-window-inactive", !focused);
}

/**
 * Applies the stored appearance and keeps this window following it — both the
 * system setting and changes made in Settings. The macOS accent and the
 * window's key state come from main so native and in-app chrome agree.
 */
export function initTheme(): void {
  apply();
  darkQuery.addEventListener("change", apply);
  window.crane.prefs.onChange((prefs) => {
    appearance = prefs.appearance;
    apply();
  });
  void window.crane.prefs.get().then((prefs) => {
    appearance = prefs.appearance;
    apply();
  });
  void window.crane.appearance
    .accentColor()
    .then(applyAccent)
    .catch(() => {});
  window.crane.appearance.onAccentColorChange(applyAccent);
  void window.crane.window
    .isFocused()
    .then(applyWindowFocus)
    .catch(() => applyWindowFocus(true));
  window.crane.window.onFocusChange(applyWindowFocus);
}
