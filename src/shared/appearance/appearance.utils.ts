/**
 * macOS accent colours arrive as `RRGGBBAA`. Selection fills need white text
 * at readable contrast, so the accent is mixed toward black until it passes.
 */
const FALLBACK_ACCENT = "#0A84FF";
const BLUE_ACCENTS = new Set(["#0A84FF", "#007AFF"]);
const BLUE_ACCENT = { dark: "#0A84FF", light: "#007AFF" } as const;
const BLUE_SELECTION = { dark: "#0058D0", light: "#0064E1" } as const;

export const SYSTEM_ACCENTS = [
  "#0A84FF", // blue
  "#AF52DE", // purple
  "#FF2D55", // pink
  "#FF3B30", // red
  "#FF9500", // orange
  "#FFCC00", // yellow
  "#34C759", // green
  "#8E8E93", // graphite
] as const;

export function normalizeAccent(input: string): string | null {
  const value = input.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(value)) return null;
  return `#${value.slice(0, 6).toUpperCase()}`;
}

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1, 7), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex([r, g, b]: [number, number, number]): string {
  return `#${[r, g, b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("")}`;
}

export function relativeLuminance(hex: string): number {
  const [r, g, b] = channels(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrastRatio(a: string, b: string): number {
  const first = relativeLuminance(a);
  const second = relativeLuminance(b);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** Composite `foreground` at `alpha` over an opaque `background`. */
export function compositeOver(foreground: string, background: string, alpha: number): string {
  const fg = channels(foreground);
  const bg = channels(background);
  return toHex([fg[0] * alpha + bg[0] * (1 - alpha), fg[1] * alpha + bg[1] * (1 - alpha), fg[2] * alpha + bg[2] * (1 - alpha)]);
}

/**
 * Folder icons render at 90% opacity. Keep the approved system blue as-is;
 * other accents are darkened until the rendered icon clears 3:1 on the
 * inactive selected fill (the worst light-mode background).
 */
export function accentIconFor(input: string, background: string, minimumContrast = 3, opacity = 0.9): string {
  const accent = normalizeAccent(input) ?? FALLBACK_ACCENT;
  if (BLUE_ACCENTS.has(accent)) return accent;
  const bg = normalizeAccent(background) ?? "#FFFFFF";
  const [r, g, b] = channels(accent);
  let factor = 1;
  let icon = accent;
  for (let step = 0; step < 64; step += 1) {
    if (contrastRatio(compositeOver(icon, bg, opacity), bg) >= minimumContrast) return icon;
    factor *= 0.94;
    icon = toHex([r * factor, g * factor, b * factor]);
  }
  return icon;
}

/** macOS reports one blue for both appearances; use the matching system blue. */
export function accentForTheme(input: string, theme: "dark" | "light"): string {
  const accent = normalizeAccent(input) ?? BLUE_ACCENT[theme];
  return BLUE_ACCENTS.has(accent) ? BLUE_ACCENT[theme] : accent;
}

/**
 * Derive the selected-content fill from an accent. Starts at 82% (the design
 * direction's mix) and darkens in small steps until white text passes WCAG AA
 * (4.5:1); non-blue accents keep extra headroom. Yellow and orange therefore
 * clamp much further than blue or purple.
 */
export function accentSelectionFor(input: string, theme: "dark" | "light" = "dark", minimumContrast = 6): string {
  const accent = normalizeAccent(input) ?? FALLBACK_ACCENT;
  if (BLUE_ACCENTS.has(accent)) return BLUE_SELECTION[theme];
  const [r, g, b] = channels(accent);
  let factor = 0.82;
  let selection = toHex([r * factor, g * factor, b * factor]);
  for (let step = 0; step < 64; step += 1) {
    if (contrastRatio("#FFFFFF", selection) >= minimumContrast) return selection;
    factor *= 0.94;
    selection = toHex([r * factor, g * factor, b * factor]);
  }
  return selection;
}
