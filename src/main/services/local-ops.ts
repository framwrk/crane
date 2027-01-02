import { basename, dirname, join } from "path";
import { isLinux, isWindows } from "@shared/platform/platform.utils";
import { execFile } from "node:child_process";
import { promises as fs } from "fs";
import { linuxEjectCommand } from "./linux-eject";
import { localPath } from "@shared/path/path.utils";
import { rename } from "./local-rename";
import { shell } from "electron";
import { volumes } from "./local-fs";

export { rename };

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function eexist(p: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(`"${basename(p)}" already exists`);
  err.code = "EEXIST";
  return err;
}

/** Create "untitled folder" (or "untitled folder 2"…) and return its path. */
export async function mkdirUnique(parentDir: string): Promise<string> {
  for (let i = 1; i < 1000; i++) {
    const name = i === 1 ? "untitled folder" : `untitled folder ${i}`;
    const p = localPath.fromNative(join(parentDir, name));
    if (await exists(p)) continue;
    await fs.mkdir(p);
    return p;
  }
  throw new Error("Could not find a free folder name");
}

export async function trash(paths: string[]): Promise<void> {
  for (const p of paths) {
    await shell.trashItem(localPath.toNative(p));
  }
}

/** Move each source into destDir. Returns new paths. Never overwrites. */
export async function moveMany(sources: string[], destDir: string): Promise<string[]> {
  const out: string[] = [];
  const folder = localPath.fromNative(destDir);
  for (const source of sources) {
    const src = localPath.fromNative(source);
    const dest = localPath.fromNative(join(folder, basename(src)));
    if (src === dest) continue;
    if (dirname(src) === folder) continue;
    if (await exists(dest)) throw eexist(dest);
    try {
      await fs.rename(src, dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
      // Cross-volume move: copy then delete.
      await fs.cp(src, dest, {
        recursive: true,
        errorOnExist: true,
        force: false,
        preserveTimestamps: true,
      });
      await fs.rm(src, { recursive: true });
    }
    out.push(dest);
  }
  return out;
}

export function revealInFinder(p: string): void {
  shell.showItemInFolder(localPath.toNative(p));
}

export async function openWithDefault(p: string): Promise<void> {
  const err = await shell.openPath(localPath.toNative(p));
  if (err) throw new Error(err);
}

function run(file: string, ...args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(file, args, (error, _stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve();
    });
  });
}

/**
 * Eject a mounted volume. The renderer supplies the path, so it must match a
 * currently mounted, non-boot volume; "/" and arbitrary paths never reach
 * the commands below.
 */
export async function ejectVolume(mountPath: string): Promise<void> {
  const volume = isWindows ? undefined : (await volumes()).find((v) => v.path === mountPath);
  if (!volume || volume.isRoot) {
    const err: NodeJS.ErrnoException = new Error(
      isWindows ? "Eject this drive from File Explorer or the taskbar" : "Only mounted volumes can be ejected",
    );
    err.code = "EINVAL";
    throw err;
  }
  const [eject, unmount] = isLinux
    ? [await linuxEjectCommand(mountPath), ["umount", mountPath]]
    : [
        ["/usr/sbin/diskutil", "eject", mountPath],
        ["/usr/sbin/diskutil", "unmount", mountPath],
      ];
  try {
    await run(eject[0], ...eject.slice(1));
  } catch (err) {
    try {
      // Network shares and disk images have no ejectable device; unmounting is
      // the file manager's equivalent for them. Busy volumes fail both ways.
      await run(unmount[0], ...unmount.slice(1));
    } catch {
      const reason = (err as Error).message.replace(/^gio: \S+: /, "");
      throw new Error(`Could not eject "${volume.name}": ${reason}`);
    }
  }
}
