import { access, readFile } from "node:fs/promises";
import type { VolumeInfo } from "@shared/fs/fs.types";
import { constants } from "node:fs";
import { platform } from "@shared/platform/platform.utils";
import { posix } from "node:path";

/** Where Linux desktops mount the drives and cards people plug in. */
const PLUGGED_IN = ["/media", "/run/media"];

/** Mount points that hold drives and shares, as opposed to parts of the system. */
const DRIVE_FOLDERS = [...PLUGGED_IN, "/mnt"];

function isInside(path: string, folder: string): boolean {
  return path === folder || path.startsWith(`${folder}/`);
}

/** The kernel writes spaces, tabs, line breaks and backslashes in a path as octal. */
function decodePath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/** Exported for the unit test. `table` is `/proc/self/mounts`: device, mount point, type and options per line. */
export function parseMounts(table: string): VolumeInfo[] {
  // A share that mounts on first use is listed once for the trigger and once for itself.
  const paths = new Set(table.split("\n").flatMap((line) => (line ? [decodePath(line.split(" ")[1] ?? "")] : [])));
  return [
    { name: platform.systemDrive, path: "/", isRoot: true },
    ...[...paths]
      .filter((path) => DRIVE_FOLDERS.some((folder) => isInside(path, folder)))
      .sort((a, b) => a.localeCompare(b))
      .map((path) => ({
        name: posix.basename(path),
        path,
        isRoot: false,
        ...(PLUGGED_IN.some((folder) => isInside(path, folder)) ? { removable: true } : {}),
      })),
  ];
}

/** The system's own file system, then mounted drives, leaving out those in another person's folder. */
export async function linuxVolumes(): Promise<VolumeInfo[]> {
  const all = parseMounts(await readFile("/proc/self/mounts", "utf8").catch(() => ""));
  const reachable = await Promise.all(
    all.map((volume) =>
      // Ask about the folder around the mount: a network drive that is offline would never answer.
      access(posix.dirname(volume.path), constants.X_OK).then(
        () => true,
        () => false,
      ),
    ),
  );
  return all.filter((_volume, index) => reachable[index]);
}
