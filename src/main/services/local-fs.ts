import type { DirListing, Entry, KnownFolders, VolumeInfo } from "@shared/fs/fs.types";
import { type Dirent, type Stats, promises as fs } from "fs";
import { isLinux, isWindows, platform } from "@shared/platform/platform.utils";
import { join, resolve } from "path";
import { execFile } from "child_process";
import { homedir } from "os";
import { linuxVolumes } from "./linux-mounts";
import { localPath } from "@shared/path/path.utils";
import { mapLimit } from "../utils/concurrency";
import { windowsDrives } from "./windows-drives";

const STAT_CONCURRENCY = 64;

/**
 * Mount paths under /Volumes that Finder hides because they were mounted with
 * MNT_DONTBROWSE (`nobrowse` in `mount` output), such as the Recovery volume.
 * Exported for the unit test; not used elsewhere.
 */
export function parseNobrowseVolumes(mountOutput: string): Set<string> {
  const hidden = new Set<string>();
  for (const line of mountOutput.split("\n")) {
    const match = /^.+ on (\/Volumes\/.+) \(([^)]*)\)\s*$/.exec(line);
    if (!match) continue;
    const [, mountPoint, options] = match;
    if (options.split(",").some((option) => option.trim() === "nobrowse")) hidden.add(mountPoint);
  }
  return hidden;
}

function readMountTable(): Promise<string> {
  return new Promise((resolve) => {
    execFile("/sbin/mount", [], { encoding: "utf8" }, (err, stdout) => {
      resolve(err ? "" : stdout);
    });
  });
}

function entryFromStats(name: string, path: string, dirent: Dirent, stats: Stats | null): Entry {
  const isLink = dirent.isSymbolicLink();
  const kind: Entry["kind"] = isLink ? "symlink" : dirent.isDirectory() ? "dir" : "file";
  let targetKind: Entry["targetKind"];
  if (isLink) {
    targetKind = stats == null ? "unknown" : stats.isDirectory() ? "dir" : "file";
  }
  // For symlinks, stats (when resolvable) describe the target, which is what
  // the UI wants for size/mtime; a broken link falls back to zeros.
  return {
    name,
    path,
    kind,
    ...(isLink ? { targetKind } : {}),
    size: stats?.size ?? 0,
    mtimeMs: stats?.mtimeMs ?? 0,
    mode: stats?.mode ?? 0,
    hidden: name.startsWith("."),
  };
}

/**
 * The form of a local path the app uses everywhere. On Windows that also pins
 * a path without a drive, such as `/`, to the drive it means right now.
 */
function appPath(p: string): string {
  return isWindows ? localPath.fromNative(resolve(p)) : p;
}

export async function listDir(path: string): Promise<DirListing> {
  const dirPath = appPath(path);
  const dirents = await fs.readdir(dirPath, { withFileTypes: true });
  const entries = await mapLimit(dirents, STAT_CONCURRENCY, async (d) => {
    const full = localPath.fromNative(join(dirPath, d.name));
    let stats: Stats | null = null;
    try {
      stats = await fs.stat(full);
    } catch {
      try {
        stats = await fs.lstat(full);
      } catch {
        stats = null;
      }
    }
    return entryFromStats(d.name, full, d, stats);
  });

  let availBytes: number | null = null;
  try {
    const sfs = await fs.statfs(dirPath);
    availBytes = Number(sfs.bavail) * Number(sfs.bsize);
  } catch {
    availBytes = null;
  }

  return { path: dirPath, entries, availBytes };
}

export async function statEntry(path: string): Promise<Entry> {
  const p = appPath(path);
  const lstats = await fs.lstat(p);
  const isLink = lstats.isSymbolicLink();
  let stats: Stats = lstats;
  let targetKind: Entry["targetKind"];
  if (isLink) {
    try {
      stats = await fs.stat(p);
      targetKind = stats.isDirectory() ? "dir" : "file";
    } catch {
      targetKind = "unknown";
    }
  }
  const name = localPath.isRoot(p) ? p : p.slice(p.lastIndexOf("/") + 1);
  return {
    name,
    path: p,
    kind: isLink ? "symlink" : stats.isDirectory() ? "dir" : "file",
    ...(isLink ? { targetKind } : {}),
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    mode: stats.mode,
    hidden: name.startsWith("."),
  };
}

/** Read up to maxBytes for inspector previews. */
export async function readBytes(p: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.open(p, "r");
  try {
    const { size } = await handle.stat();
    const buf = Buffer.alloc(Math.min(size, maxBytes));
    await handle.read(buf, 0, buf.length, 0);
    return buf;
  } finally {
    await handle.close();
  }
}

export function homeDir(): string {
  return localPath.fromNative(homedir());
}

/**
 * `locate` gives the real place of a folder that can be moved, as OneDrive does
 * with Desktop and Documents, or that has a translated name on Linux. Linux
 * answers with the home folder itself when it has no setting for one.
 */
export function knownFolders(
  locate?: (folder: "desktop" | "documents" | "downloads" | "videos" | "music" | "pictures") => string,
): KnownFolders {
  const home = homeDir();
  const find = (folder: Parameters<NonNullable<typeof locate>>[0], name: string): string => {
    try {
      const path = localPath.fromNative(locate?.(folder) || home);
      if (path !== home) return path;
    } catch {
      // The system does not know this folder; it is usually in the home folder.
    }
    return localPath.fromNative(join(home, name));
  };
  return {
    home,
    desktop: find("desktop", "Desktop"),
    documents: find("documents", "Documents"),
    downloads: find("downloads", "Downloads"),
    movies: find("videos", platform.moviesFolder),
    music: find("music", "Music"),
    pictures: find("pictures", "Pictures"),
  };
}

export async function volumes(): Promise<VolumeInfo[]> {
  if (isWindows) return windowsDrives();
  if (isLinux) return linuxVolumes();
  const out: VolumeInfo[] = [];
  let names: string[] = [];
  try {
    names = await fs.readdir("/Volumes");
  } catch {
    names = [];
  }
  // Hide the same volumes Finder does: anything mounted with nobrowse (for
  // example Recovery). If `mount` is unavailable, keep the old behavior.
  const hidden = parseNobrowseVolumes(await readMountTable());
  // /Volumes contains a symlink to "/" for the boot volume; use it for the
  // user-visible boot volume name and point it at "/".
  for (const name of names.filter((n) => !n.startsWith(".")).sort()) {
    const p = join("/Volumes", name);
    if (hidden.has(p)) continue;
    try {
      const link = await fs.readlink(p).catch(() => null);
      if (link === "/") {
        out.unshift({ name, path: "/", isRoot: true });
      } else {
        await fs.access(p);
        out.push({ name, path: p, isRoot: false });
      }
    } catch {
      // Unreadable volume (e.g. Time Machine snapshot mid-unmount); skip.
    }
  }
  if (!out.some((v) => v.isRoot)) {
    out.unshift({ name: platform.systemDrive, path: "/", isRoot: true });
  }
  return out;
}
