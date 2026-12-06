/**
 * One mapping for the native window tint and the Settings preview.
 *
 * Strength is the tint alpha; Color swaps `sidebar` -> `menu` (from Color 1)
 * and adds a neutral mute layer. Floors keep text readable. Values mirror the
 * approved prototype and Atlas's feasibility probe.
 */
export type GlassTheme = "dark" | "light";
export type GlassMaterial = "sidebar" | "menu";
export type GlassMode = "glass" | "opaque" | "inactive";

type ThemeConstants = {
  strength: readonly [number, number, number];
  d0: number;
  floor: { sidebar: number; menuAtD0: number; menuAtZero: number };
  sidebarAlpha: number;
  chromeRGB: readonly [number, number, number];
  sidebarRGB: readonly [number, number, number];
  /** Native inactive material is a flat gray; the same value is drawn in the preview plate. */
  inactiveGray: number;
  material: Record<GlassMaterial, { gray: number }>;
};

const THEME: Record<GlassTheme, ThemeConstants> = {
  dark: {
    strength: [0.9, 0.66, 0.44],
    d0: 0.33,
    floor: { sidebar: 0.44, menuAtD0: 0.51, menuAtZero: 0.58 },
    sidebarAlpha: 0.2,
    chromeRGB: [14, 15, 18],
    sidebarRGB: [30, 31, 36],
    inactiveGray: 40,
    material: {
      sidebar: { gray: 58 },
      menu: { gray: 66 },
    },
  },
  light: {
    strength: [0.9, 0.62, 0.34],
    d0: 0.55,
    floor: { sidebar: 0.05, menuAtD0: 0.05, menuAtZero: 0.37 },
    sidebarAlpha: 0.26,
    chromeRGB: [236, 236, 239],
    sidebarRGB: [246, 246, 248],
    inactiveGray: 240,
    material: {
      sidebar: { gray: 227 },
      menu: { gray: 213 },
    },
  },
};

export interface GlassMappingInput {
  theme: GlassTheme;
  strength?: number;
  color?: number;
  enabled?: boolean;
  reduceTransparency?: boolean;
  active?: boolean;
  /** Commit-time material; used while a Color drag is still previewing. */
  material?: GlassMaterial;
}

export interface GlassInactiveSurface {
  /** Flat native inactive material; the preview uses the same gray as its plate. */
  base: string;
  tint: string;
  mute: string;
  sidebar: string;
}

export interface GlassMapping {
  mode: GlassMode;
  material: GlassMaterial;
  strengthAlpha: number;
  floor: number;
  tint: number;
  mute: number;
  muteRGB: readonly [number, number, number];
  chromeRGB: readonly [number, number, number];
  sidebarRGB: readonly [number, number, number];
  sidebarAlpha: number;
  inactive: GlassInactiveSurface;
}

export function glassMapping({
  theme,
  strength = 50,
  color = 0,
  enabled = true,
  reduceTransparency = false,
  active = true,
  material,
}: GlassMappingInput): GlassMapping {
  const constants = THEME[theme];
  const s = Math.max(0, Math.min(100, strength)) / 100;
  const c = Math.max(0, Math.min(100, color)) / 100;
  const [atSolid, atDefault, atClear] = constants.strength;
  const strengthAlpha =
    s <= 0.5 ? atSolid + (atDefault - atSolid) * (s / 0.5) : atDefault + (atClear - atDefault) * ((s - 0.5) / 0.5);

  const resolvedMaterial = material ?? (c > 0 ? "menu" : "sidebar");
  // While a committed material is previewing, keep the draft inside that
  // material's range: sidebar has no mute; menu keeps at least the first step.
  const effectiveColor = material === "sidebar" ? 0 : material === "menu" ? Math.max(c, 0.01) : c;
  const mute = effectiveColor > 0 ? constants.d0 * (1 - effectiveColor) : 0;
  const floor =
    resolvedMaterial === "sidebar"
      ? constants.floor.sidebar
      : constants.floor.menuAtZero + (constants.floor.menuAtD0 - constants.floor.menuAtZero) * (mute / constants.d0);
  const tint = Math.max(strengthAlpha, floor);
  const materialGray = constants.material[resolvedMaterial].gray;
  const muteRGB = constants.chromeRGB.map((channel) =>
    Math.round(channel * tint + materialGray * (1 - tint)),
  ) as unknown as readonly [number, number, number];
  const inactiveGray = constants.inactiveGray;

  return {
    mode: !enabled || reduceTransparency ? "opaque" : active ? "glass" : "inactive",
    material: resolvedMaterial,
    strengthAlpha,
    floor,
    tint,
    mute,
    muteRGB,
    chromeRGB: constants.chromeRGB,
    sidebarRGB: constants.sidebarRGB,
    sidebarAlpha: constants.sidebarAlpha,
    inactive: {
      base: `rgb(${inactiveGray}, ${inactiveGray}, ${inactiveGray})`,
      tint: `rgba(${constants.chromeRGB.join(",")},${tint})`,
      mute: `rgba(${muteRGB.join(",")},${mute})`,
      sidebar: `rgba(${constants.sidebarRGB.join(",")},${constants.sidebarAlpha})`,
    },
  };
}
