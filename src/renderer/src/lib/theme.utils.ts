import { type GlassMaterial, glassMapping } from "@shared/appearance/glass.utils";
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
let glassEnabled = true;
let glassStrength = 50;
let glassColor = 0;
let glassDraft: { strength?: number; color?: number } | null = null;
const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
let reduceTransparency = reducedTransparency.matches;

function apply(): void {
  const dark = appearance === "dark" || (appearance === "system" && darkQuery.matches);
  document.documentElement.classList.toggle("dark", dark);
  applyAccent(accent);
  applyGlass();
}

function applyGlass(): void {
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
 * A committed slider value replaces only its own draft field. The other slider
 * can keep previewing until its own commit.
 */
export function commitGlassDraft(patch: { strength?: number; color?: number }): void {
  if (patch.strength !== undefined) {
    glassStrength = patch.strength;
    if (glassDraft) glassDraft.strength = undefined;
  }
  if (patch.color !== undefined) {
    glassColor = patch.color;
    if (glassDraft) glassDraft.color = undefined;
  }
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
  window.crane.prefs.onChange((prefs) => {
    appearance = prefs.appearance;
    glassEnabled = prefs.glassEnabled;
    glassStrength = prefs.glassStrength;
    glassColor = prefs.glassColor;
    if (!prefs.glassEnabled || reduceTransparency) glassDraft = null;
    apply();
  });
  void window.crane.prefs.get().then((prefs) => {
    appearance = prefs.appearance;
    glassEnabled = prefs.glassEnabled;
    glassStrength = prefs.glassStrength;
    glassColor = prefs.glassColor;
    glassDraft = null;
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
