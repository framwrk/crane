import { describe, expect, test } from "bun:test";
import { selectGlassPlateSet } from "../src/shared/appearance/glass-plates.utils";

const sets = [{ major: 24 }, { major: 26 }, { major: 27 }];

describe("liquid glass plate selection", () => {
  test("picks the newest set not newer than macOS", () => {
    expect(selectGlassPlateSet("24.6.0", sets)?.major).toBe(24);
    expect(selectGlassPlateSet("25.0", sets)?.major).toBe(24);
    expect(selectGlassPlateSet("26.0.1", sets)?.major).toBe(26);
    expect(selectGlassPlateSet("27.2.1", sets)?.major).toBe(27);
    expect(selectGlassPlateSet("28.0", sets)?.major).toBe(27);
  });

  test("falls back to the oldest set on older macOS and the newest when unknown", () => {
    expect(selectGlassPlateSet("13.6", sets)?.major).toBe(24);
    expect(selectGlassPlateSet(null, sets)?.major).toBe(27);
    expect(selectGlassPlateSet("", sets)?.major).toBe(27);
    expect(selectGlassPlateSet("26.5", [{ major: 27 }, { major: 24 }, { major: 26 }])?.major).toBe(26);
    expect(selectGlassPlateSet("27.2.1", [])).toBeUndefined();
  });
});
