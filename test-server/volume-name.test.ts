import { describe, expect, test } from "bun:test";
import { rootNameFor, volumeNameFor } from "../src/renderer/src/lib/volume.utils";
import type { VolumeInfo } from "../src/shared/fs/fs.types";
import { platform } from "../src/shared/platform/platform.utils";

const volumes: VolumeInfo[] = [
  { name: "Macintosh HD", path: "/", isRoot: true },
  { name: "Backup", path: "/Volumes/Backup", isRoot: false },
];

describe("volumeNameFor", () => {
  test("labels the root with the boot volume", () => {
    expect(volumeNameFor("/", volumes, false)).toBe("Macintosh HD");
  });

  test("uses the current volume for a nested path", () => {
    expect(volumeNameFor("/Volumes/Backup/folder", volumes, false)).toBe("Backup");
    expect(volumeNameFor("/Volumes/Backup", volumes, false)).toBe("Backup");
  });

  test("keeps the boot volume for paths outside a mounted volume", () => {
    expect(volumeNameFor("/Users/crane", volumes, false)).toBe("Macintosh HD");
    expect(volumeNameFor("/Volumes/Backup2", volumes, false)).toBe("Macintosh HD");
  });

  test("falls back when no volumes are loaded", () => {
    expect(volumeNameFor("/Volumes/Backup/folder", [], false)).toBe(platform.systemDrive);
  });
});

describe("on Windows", () => {
  const drives: VolumeInfo[] = [
    { name: "Windows (C:)", path: "C:/", isRoot: true },
    { name: "Backup (E:)", path: "E:/", isRoot: false, removable: true },
  ];

  test("the drive in the path names it", () => {
    expect(volumeNameFor("C:/", drives, true)).toBe("Windows (C:)");
    expect(volumeNameFor("E:/Photos/2026", drives, true)).toBe("Backup (E:)");
  });

  test("an unlisted drive or network share goes by its address", () => {
    expect(volumeNameFor("Z:/Shared", drives, true)).toBe("Z:");
    expect(volumeNameFor("//nas/media/tv", drives, true)).toBe("\\\\nas\\media");
  });

  test("the first folder in a path is its own drive there, and always / on macOS", () => {
    expect(rootNameFor("E:/Photos", drives, true)).toBe("Backup (E:)");
    expect(rootNameFor("/Volumes/Backup/folder", volumes, false)).toBe("Macintosh HD");
  });
});
