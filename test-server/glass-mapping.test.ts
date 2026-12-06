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

  test("off and Reduce Transparency select the opaque mode", () => {
    expect(glassMapping({ theme: "dark", enabled: false }).mode).toBe("opaque");
    expect(glassMapping({ theme: "light", reduceTransparency: true }).mode).toBe("opaque");
    expect(glassMapping({ theme: "dark", active: false }).mode).toBe("inactive");
  });

  test("every window and preview combination resolves through one mapping", () => {
    const combos = [
      { strength: 50, color: 0 },
      { strength: 100, color: 100 },
      { strength: 0, color: 50 },
      { strength: 100, color: 0 },
      { enabled: false },
      { reduceTransparency: true },
      { active: false },
    ] as const;
    for (const theme of ["dark", "light"] as const) {
      for (const combo of combos) {
        const mapping = glassMapping({ theme, ...combo });
        const color = "color" in combo ? combo.color : 0;
        expect(mapping.mode).toBe(
          "enabled" in combo || "reduceTransparency" in combo ? "opaque" : "active" in combo ? "inactive" : "glass",
        );
        expect(mapping.material).toBe(color > 0 ? "menu" : "sidebar");
        expect(mapping.tint >= mapping.floor - 1e-9).toBe(true);
        expect(mapping.tint <= 0.9 + 1e-9).toBe(true);
        expect(mapping.recipe).toEqual(
          mapping.material === "sidebar"
            ? {
                blur: 24,
                saturate: theme === "dark" ? 2.2 : 1.7,
                base: theme === "dark" ? [44, 44, 44, 0.816] : [231, 231, 231, 0.898],
                gray: theme === "dark" ? 58 : 227,
              }
            : {
                blur: 24,
                saturate: theme === "dark" ? 2.4 : 1.9,
                base: theme === "dark" ? [45, 45, 45, 0.718] : [232, 232, 232, 0.765],
                gray: theme === "dark" ? 66 : 213,
              },
        );
      }
    }
  });
});
