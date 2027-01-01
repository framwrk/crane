import type { VolumeInfo } from "@shared/fs/fs.types";
import { createLocalPath } from "@shared/path/path.utils";
import { isWindows } from "@shared/platform/platform.utils";

/** Longest volume path that contains the directory; boot volume otherwise. */
export function volumeNameFor(cwd: string, volumes: VolumeInfo[], windows = isWindows): string {
  if (windows) {
    const root = createLocalPath(true).segments(cwd)[0];
    // A network folder opened by its address is on no listed drive, so its share names it.
    return volumes.find((v) => v.path === root?.path)?.name ?? root?.name ?? "";
  }
  const match = volumes
    .filter((v) => v.path === "/" || cwd === v.path || cwd.startsWith(`${v.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return match?.name ?? "Macintosh HD";
}

/** The volume name for the first folder in the path to `cwd`: always "/" on macOS, the drive on Windows. */
export function rootNameFor(cwd: string, volumes: VolumeInfo[], windows = isWindows): string {
  return volumeNameFor(windows ? cwd : "/", volumes, windows);
}
