import type { Entry } from "@shared/fs/fs.types";

/** Also joins local paths, whose Windows roots (`C:/`) end in a slash like `/` does. */
export function joinRemote(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

export function remoteError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

export function alreadyExists(p: string): NodeJS.ErrnoException {
  return remoteError("EEXIST", `"${p.slice(p.lastIndexOf("/") + 1)}" already exists`);
}

/** Reject with ETIMEDOUT after `timeoutMs`, running `onTimeout` first to drop the stuck connection. */
export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout?.();
      } catch {
        // The connection is already gone.
      }
      reject(remoteError("ETIMEDOUT", message));
    }, timeoutMs);
    timer.unref?.();
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * Add up a folder tree one listing at a time. `list` reports only what counts:
 * folders to descend into and the size of everything else. A subfolder that
 * can't be listed adds nothing, unless `fatal` says the connection itself
 * failed. A root that can't be listed is an error: its total is unknown, not 0.
 */
export async function sumFolder(
  root: string,
  list: (dir: string) => Promise<Pick<Entry, "kind" | "path" | "size">[]>,
  fatal: (err: unknown) => boolean,
): Promise<number> {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Pick<Entry, "kind" | "path" | "size">[];
    try {
      entries = await list(dir);
    } catch (err) {
      if (dir === root || fatal(err)) throw err;
      continue;
    }
    for (const entry of entries) {
      if (entry.kind === "dir") stack.push(entry.path);
      else total += entry.size;
    }
  }
  return total;
}

export function isTimeout(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | null)?.code === "ETIMEDOUT";
}
