import { describe, expect, test } from "bun:test";
import type { VolumeInfo } from "../src/shared/fs/fs.types";
import { volumeNameFor } from "../src/renderer/src/lib/volume.utils";

const volumes: VolumeInfo[] = [
  { name: "Macintosh HD", path: "/", isRoot: true },
  { name: "Backup", path: "/Volumes/Backup", isRoot: false },
];

describe("volumeNameFor", () => {
  test("labels the root with the boot volume", () => {
    expect(volumeNameFor("/", volumes)).toBe("Macintosh HD");
  });

  test("uses the current volume for a nested path", () => {
    expect(volumeNameFor("/Volumes/Backup/folder", volumes)).toBe("Backup");
    expect(volumeNameFor("/Volumes/Backup", volumes)).toBe("Backup");
  });

  test("keeps the boot volume for paths outside a mounted volume", () => {
    expect(volumeNameFor("/Users/crane", volumes)).toBe("Macintosh HD");
    expect(volumeNameFor("/Volumes/Backup2", volumes)).toBe("Macintosh HD");
  });

  test("falls back when no volumes are loaded", () => {
    expect(volumeNameFor("/Volumes/Backup/folder", [])).toBe("Macintosh HD");
  });
});
