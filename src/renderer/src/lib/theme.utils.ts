import { type GlassMaterial, glassMapping } from "@shared/appearance/glass.utils";
import {
  SETTINGS_ACCENT_SURFACES,
  accentForTheme,
  accentIconFor,
  accentSelectionFor,
  accentTextFor,
  normalizeAccent,
} from "@shared/appearance/appearance.utils";
import { getPreferences, loadPreferences, onPreferencesChange } from "@/store/preferences.store";
import { isLinux } from "@shared/platform/platform.utils";

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const FALLBACK_ACCENT = "#0A84FF";
let accent = FALLBACK_ACCENT;
let glassDraft: { strength?: number; color?: number } | null = null;
const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
let reduceTransparency = reducedTransparency.matches;

function apply(): void {
  const { appearance } = getPreferences();
  const dark = appearance === "dark" || (appearance === "system" && darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
  applyAccent(accent);
  applyGlass();
}

function applyGlass(): void {
  const { glassStrength, glassColor } = getPreferences();
  // Linux has no native glass to show through the page.
  const glassEnabled = getPreferences().glassEnabled && !isLinux;
  const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
  const committedMaterial: GlassMaterial = glassColor > 0 ? "menu" : "sidebar";
  const mapping = glassMapping({
    theme,
    strength: glassDraft?.strength ?? glassStrength,
    color: glassDraft?.color ?? glassColor,
    material: committedMaterial,
    enabled: glassEnabled,
    reduceTransparency,
    active: !document.documentElement.hasAttribute("data-window-inactive"),
  });
  const root = document.documentElement;
  root.dataset.glass = glassEnabled && !reduceTransparency ? "on" : "off";
  root.toggleAttribute("data-rt", reduceTransparency);
  root.style.setProperty("--glass-inactive-base", mapping.inactive.base);
  if (mapping.mode === "opaque") {
    root.style.setProperty("--chrome-tint", "var(--chrome-opaque)");
    root.style.setProperty("--sidebar-glass", "var(--sidebar-opaque)");
    root.style.setProperty("--sidebar-tint", "var(--sidebar-opaque)");
    root.style.setProperty("--glass-mute", "transparent");
    return;
  }
  if (mapping.mode === "inactive") {
    root.style.setProperty("--chrome-tint", mapping.inactive.tint);
    root.style.setProperty("--sidebar-glass", mapping.inactive.sidebar);
    root.style.setProperty("--sidebar-tint", mapping.inactive.sidebar);
    root.style.setProperty("--glass-mute", mapping.inactive.mute);
    return;
  }
  root.style.setProperty("--chrome-tint", `rgba(${mapping.chromeRGB.join(",")},${mapping.tint})`);
  root.style.setProperty("--sidebar-glass", `rgba(${mapping.sidebarRGB.join(",")},${mapping.sidebarAlpha})`);
  root.style.setProperty("--sidebar-tint", `rgba(${mapping.sidebarRGB.join(",")},${mapping.sidebarAlpha})`);
  root.style.setProperty("--glass-mute", `rgba(${mapping.muteRGB.join(",")},${mapping.mute})`);
}

/** Live dragging for Color (and Strength) without writing prefs yet. */
export function setGlassDraft(patch: { strength?: number; color?: number } | null): void {
  glassDraft = patch === null ? null : { ...glassDraft, ...patch };
  applyGlass();
}

/**
 * Ends one slider's preview once its save settles, showing the Preference
 * again. The other slider can keep previewing until its own commit.
 */
export function clearGlassDraft(field: "strength" | "color"): void {
  if (glassDraft) glassDraft[field] = undefined;
  if (glassDraft && glassDraft.strength === undefined && glassDraft.color === undefined) glassDraft = null;
  applyGlass();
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
  applyGlass();
}

/**
 * Applies the stored appearance and keeps this window following it — both the
 * system setting and changes made in Settings. The macOS accent and the
 * window's key state come from main so native and in-app chrome agree.
 */
export function initTheme(): void {
  apply();
  darkQuery.addEventListener("change", apply);
  reducedTransparency.addEventListener("change", () => {
    reduceTransparency = reducedTransparency.matches;
    glassDraft = null;
    applyGlass();
  });
  onPreferencesChange((prefs) => {
    if (!prefs.glassEnabled || reduceTransparency) glassDraft = null;
    apply();
  });
  // Until this lands the system appearance stands; initApp reports a failure.
  void loadPreferences().catch(() => {});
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
