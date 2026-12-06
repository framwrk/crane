import { describe, expect, test } from "bun:test";
import { glassMapping } from "../src/shared/appearance/glass.utils";

const close = (value: number, expected: number): boolean => Math.abs(value - expected) < 0.002;

describe("liquid glass mapping", () => {
  test("defaults reproduce today's tint exactly", () => {
    const dark = glassMapping({ theme: "dark", strength: 50, color: 0 });
    expect(close(dark.tint, 0.66)).toBe(true);
    expect(dark.material).toBe("sidebar");
    expect(dark.mute).toBe(0);
    const light = glassMapping({ theme: "light", strength: 50, color: 0 });
    expect(close(light.tint, 0.62)).toBe(true);
    expect(light.material).toBe("sidebar");
  });

  test("strength endpoints and clamps", () => {
    expect(close(glassMapping({ theme: "dark", strength: 0 }).tint, 0.9)).toBe(true);
    expect(close(glassMapping({ theme: "dark", strength: 100, color: 0 }).tint, 0.44)).toBe(true);
    expect(close(glassMapping({ theme: "light", strength: 100, color: 0 }).tint, 0.34)).toBe(true);
    expect(close(glassMapping({ theme: "dark", strength: -20 }).tint, 0.9)).toBe(true);
    expect(close(glassMapping({ theme: "dark", strength: 160 }).tint, 0.44)).toBe(true);
  });

  test("color floors clamp the tint at the high end", () => {
    const dark = glassMapping({ theme: "dark", strength: 100, color: 100 });
    expect(dark.material).toBe("menu");
    expect(dark.mute).toBe(0);
    expect(close(dark.tint, 0.58)).toBe(true);
    const light = glassMapping({ theme: "light", strength: 100, color: 100 });
    expect(light.material).toBe("menu");
    expect(close(light.tint, 0.37)).toBe(true);
  });

  test("color 1 keeps roughly today's color with a menu floor", () => {
    const dark = glassMapping({ theme: "dark", strength: 100, color: 1 });
    expect(dark.material).toBe("menu");
    expect(close(dark.mute, 0.3267)).toBe(true);
    expect(close(dark.floor, 0.51)).toBe(true);
    expect(close(dark.tint, 0.51)).toBe(true);
    const light = glassMapping({ theme: "light", strength: 100, color: 1 });
    expect(close(light.mute, 0.5445)).toBe(true);
    expect(close(light.floor, 0.0532)).toBe(true);
    expect(close(light.tint, 0.34)).toBe(true);
  });

  test("a committed material is used while a color drag previews", () => {
    const dragging = glassMapping({ theme: "dark", strength: 80, color: 100, material: "sidebar" });
    expect(dragging.material).toBe("sidebar");
    expect(dragging.mute).toBe(0);
    expect(close(dragging.tint, 0.528)).toBe(true);
  });

  test("a sidebar preview crossing zero keeps the sidebar mute", () => {
    for (const color of [1, 15, 30, 100]) {
      for (const theme of ["dark", "light"] as const) {
        const mapping = glassMapping({ theme, strength: 50, color, material: "sidebar" });
        expect(mapping.material).toBe("sidebar");
        expect(mapping.mute).toBe(0);
        expect(close(mapping.floor, theme === "dark" ? 0.44 : 0.05)).toBe(true);
      }
    }
  });

  test("a menu preview crossing zero keeps the menu mute", () => {
    for (const color of [0, 1]) {
      const dark = glassMapping({ theme: "dark", strength: 50, color, material: "menu" });
      expect(dark.material).toBe("menu");
      expect(close(dark.mute, 0.3267)).toBe(true);
      expect(close(dark.floor, 0.51)).toBe(true);
      const light = glassMapping({ theme: "light", strength: 50, color, material: "menu" });
      expect(light.material).toBe("menu");
      expect(close(light.mute, 0.5445)).toBe(true);
      expect(close(light.floor, 0.0532)).toBe(true);
    }
  });

  test("an arrow step across zero follows the committed material", () => {
    const before = glassMapping({ theme: "dark", strength: 50, color: 0 });
    const up = glassMapping({ theme: "dark", strength: 50, color: 5, material: before.material });
    expect(up.material).toBe("sidebar");
    expect(up.mute).toBe(0);
    const committedUp = glassMapping({ theme: "dark", strength: 50, color: 5 });
    expect(committedUp.material).toBe("menu");
    expect(committedUp.mute > 0).toBe(true);
    const down = glassMapping({ theme: "dark", strength: 50, color: 0, material: committedUp.material });
    expect(down.material).toBe("menu");
    expect(down.mute > 0).toBe(true);
    const committedDown = glassMapping({ theme: "dark", strength: 50, color: 0 });
    expect(committedDown.material).toBe("sidebar");
    expect(committedDown.mute).toBe(0);
  });

  test("inactive surfaces share the mapping tint, mute and sidebar", () => {
    for (const theme of ["dark", "light"] as const) {
      const active = glassMapping({ theme, strength: 50, color: 40 });
      const inactive = glassMapping({ theme, strength: 50, color: 40, active: false });
      expect(inactive.inactive.base).toBe(theme === "dark" ? "rgb(40, 40, 40)" : "rgb(240, 240, 240)");
      expect(inactive.inactive.tint).toBe(active.inactive.tint);
      expect(inactive.inactive.mute).toBe(active.inactive.mute);
      expect(inactive.inactive.sidebar).toBe(active.inactive.sidebar);
    }
  });

  test("off and Reduce Transparency select the opaque mode", () => {
    expect(glassMapping({ theme: "dark", enabled: false }).mode).toBe("opaque");
    expect(glassMapping({ theme: "light", reduceTransparency: true }).mode).toBe("opaque");
    expect(glassMapping({ theme: "dark", active: false }).mode).toBe("inactive");
  });

  test("every window and preview combination resolves through one mapping", () => {
    const combos = [
      { strength: 50, color: 0, floor: { dark: 0.44, light: 0.05 }, material: "sidebar" },
      { strength: 100, color: 100, floor: { dark: 0.58, light: 0.37 }, material: "menu" },
      { strength: 0, color: 50, floor: { dark: 0.545, light: 0.21 }, material: "menu" },
      { strength: 100, color: 0, floor: { dark: 0.44, light: 0.05 }, material: "sidebar" },
      { enabled: false, floor: { dark: 0.44, light: 0.05 }, material: "sidebar" },
      { reduceTransparency: true, floor: { dark: 0.44, light: 0.05 }, material: "sidebar" },
      { active: false, floor: { dark: 0.44, light: 0.05 }, material: "sidebar" },
    ] as const;
    for (const theme of ["dark", "light"] as const) {
      for (const combo of combos) {
        const { floor, material, ...input } = combo;
        const mapping = glassMapping({ theme, strength: 50, color: 0, ...input });
        expect(mapping.mode).toBe(
          "enabled" in combo || "reduceTransparency" in combo ? "opaque" : "active" in combo ? "inactive" : "glass",
        );
        expect(mapping.material).toBe(material);
        expect(close(mapping.floor, floor[theme])).toBe(true);
        expect(mapping.tint >= floor[theme] - 1e-9).toBe(true);
        expect(mapping.tint <= 0.9 + 1e-9).toBe(true);
        expect(mapping.muteRGB.every((channel) => Number.isInteger(channel) && channel >= 0 && channel <= 255)).toBe(true);
      }
    }
  });
});
