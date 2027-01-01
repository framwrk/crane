import { realpath, stat } from "node:fs/promises";
import type { LocalDropIdentity } from "@shared/ipc/ipc-api.types";
import { dirname } from "node:path";
import { localPath } from "@shared/path/path.utils";

interface StatIdentity {
  dev: bigint;
  ino: bigint;
  directory: boolean;
}

async function identity(path: string): Promise<StatIdentity | null> {
  try {
    const info = await stat(path, { bigint: true });
    return { dev: info.dev, ino: info.ino, directory: info.isDirectory() };
  } catch {
    return null;
  }
}

function same(a: StatIdentity | null, b: StatIdentity | null): boolean {
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
}

/**
 * Resolve which Finder-dropped local paths are already in the destination or
 * contain it. Device and inode identity catches symlinks and case variants
 * that plain path comparison misses. Returns the caller's original spellings.
 */
export async function localDropIdentity(paths: string[], destDir: string): Promise<LocalDropIdentity> {
  const unresolved: LocalDropIdentity = { resolved: false, sameFolder: [], containers: [] };
  const destinationPath = localPath.normalize(destDir);
  const realDestination = await realpath(destinationPath).catch(() => null);
  if (!realDestination) return unresolved;
  const destination = await identity(realDestination);
  if (!destination) return unresolved;

  const ancestors: StatIdentity[] = [];
  for (let current = realDestination; ;) {
    const key = await identity(current);
    if (key) ancestors.push(key);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const sameFolder: string[] = [];
  const containers: string[] = [];
  for (const raw of paths) {
    const path = localPath.normalize(raw);
    if (!path || path === "." || localPath.isRoot(path)) continue;
    if (same(await identity(dirname(path)), destination)) {
      sameFolder.push(raw);
      continue;
    }
    const source = await identity(path);
    if (!source || !source.directory) continue;
    if (ancestors.some((ancestor) => same(ancestor, source))) containers.push(raw);
  }

  return { resolved: true, sameFolder, containers };
}
