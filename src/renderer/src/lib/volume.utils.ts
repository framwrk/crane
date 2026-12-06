import type { VolumeInfo } from "@shared/fs/fs.types";

/** Longest volume path that contains the directory; boot volume otherwise. */
export function volumeNameFor(cwd: string, volumes: VolumeInfo[]): string {
  const match = volumes
    .filter((v) => v.path === "/" || cwd === v.path || cwd.startsWith(`${v.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  return match?.name ?? "Macintosh HD";
}
