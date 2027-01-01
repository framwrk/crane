import { expect, test } from "bun:test";
import { parseDrives, windowsDrives } from "../src/main/services/windows-drives";

test("names drives the way File Explorer does", () => {
  const output = ["E|2|STICK", "C|3|Windows", "D|5|", "F|3|", "G|2|", "Z|4|", ""].join("\r\n");
  expect(parseDrives(output, "C:\\Windows")).toEqual([
    { name: "Windows (C:)", path: "C:/", isRoot: true },
    { name: "CD Drive (D:)", path: "D:/", isRoot: false, removable: true },
    { name: "STICK (E:)", path: "E:/", isRoot: false, removable: true },
    { name: "Local Disk (F:)", path: "F:/", isRoot: false },
    { name: "USB Drive (G:)", path: "G:/", isRoot: false, removable: true },
    { name: "Network Drive (Z:)", path: "Z:/", isRoot: false },
  ]);
});

test("a label may hold the separator, and other lines are ignored", () => {
  expect(parseDrives("warning: x\nD|3|a|b\n", "D:")).toEqual([{ name: "a|b (D:)", path: "D:/", isRoot: true }]);
});

test("the system drive is always listed", () => {
  expect(parseDrives("", "c:\\windows")).toEqual([{ name: "Local Disk (C:)", path: "C:/", isRoot: true }]);
});

test.if(process.platform === "win32")("lists this computer's drives", async () => {
  const drives = await windowsDrives();
  expect(drives.filter((drive) => drive.isRoot).map((drive) => drive.path)).toEqual([
    `${(process.env.SystemDrive ?? "C:").toUpperCase()}/`,
  ]);
  for (const drive of drives) expect(drive.name).toEndWith(` (${drive.path.slice(0, 2)})`);
});
