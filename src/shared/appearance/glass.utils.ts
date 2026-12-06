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
  material: Record<
    GlassMaterial,
    { blur: number; saturate: number; base: readonly [number, number, number, number]; gray: number }
  >;
};

const THEME: Record<GlassTheme, ThemeConstants> = {
  dark: {
    strength: [0.9, 0.66, 0.44],
    d0: 0.33,
    floor: { sidebar: 0.44, menuAtD0: 0.51, menuAtZero: 0.58 },
    sidebarAlpha: 0.2,
    chromeRGB: [14, 15, 18],
    sidebarRGB: [30, 31, 36],
    material: {
      sidebar: { blur: 24, saturate: 2.2, base: [44, 44, 44, 0.816], gray: 58 },
      menu: { blur: 24, saturate: 2.4, base: [45, 45, 45, 0.718], gray: 66 },
    },
  },
  light: {
    strength: [0.9, 0.62, 0.34],
    d0: 0.55,
    floor: { sidebar: 0.05, menuAtD0: 0.05, menuAtZero: 0.37 },
    sidebarAlpha: 0.26,
    chromeRGB: [236, 236, 239],
    sidebarRGB: [246, 246, 248],
    material: {
      sidebar: { blur: 24, saturate: 1.7, base: [231, 231, 231, 0.898], gray: 227 },
      menu: { blur: 24, saturate: 1.9, base: [232, 232, 232, 0.765], gray: 213 },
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
  recipe: ThemeConstants["material"][GlassMaterial];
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
  const mute = c > 0 ? constants.d0 * (1 - c) : 0;
  const floor =
    resolvedMaterial === "sidebar"
      ? constants.floor.sidebar
      : constants.floor.menuAtZero + (constants.floor.menuAtD0 - constants.floor.menuAtZero) * (mute / constants.d0);
  const tint = Math.max(strengthAlpha, floor);
  const recipe = constants.material[resolvedMaterial];
  const muteRGB = constants.chromeRGB.map((channel) =>
    Math.round(channel * tint + recipe.gray * (1 - tint)),
  ) as unknown as readonly [number, number, number];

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
    recipe,
  };
}
