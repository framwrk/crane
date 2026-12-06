import type { GlassMaterial, GlassTheme } from "@shared/appearance/glass.utils";
import darkMenu from "@renderer/assets/glass-plates/macos-27/dark-menu.png";
import darkSidebar from "@renderer/assets/glass-plates/macos-27/dark-sidebar.png";
import lightMenu from "@renderer/assets/glass-plates/macos-27/light-menu.png";
import lightSidebar from "@renderer/assets/glass-plates/macos-27/light-sidebar.png";
import { selectGlassPlateSet } from "@shared/appearance/glass-plates.utils";

export interface GlassPlateSet {
  major: number;
  plates: Record<GlassTheme, Record<GlassMaterial, string>>;
}

/** Ship one folder per macOS major; only 27 is captured so far. */
export const GLASS_PLATE_SETS: readonly GlassPlateSet[] = [
  {
    major: 27,
    plates: {
      dark: { sidebar: darkSidebar, menu: darkMenu },
      light: { sidebar: lightSidebar, menu: lightMenu },
    },
  },
];

export function glassPlateFor(systemVersion: string | null | undefined, theme: GlassTheme, material: GlassMaterial): string {
  const set = selectGlassPlateSet(systemVersion, GLASS_PLATE_SETS) ?? GLASS_PLATE_SETS[0];
  return set.plates[theme][material];
}
