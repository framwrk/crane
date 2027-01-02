import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The path in "Mount(0): NAME -> file:///media/NAME", or nothing for other lines and for shares. */
function mountedAt(line: string): string | undefined {
  const url = line.trimStart().startsWith("Mount(") ? line.split(" -> ").at(-1) : undefined;
  try {
    return url?.startsWith("file:") ? fileURLToPath(url) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the desktop can do with a drive, from the output of `gio mount -li`.
 * Exported for the unit test.
 */
export function gioAction(listing: string, mountPath: string): "--eject" | "--unmount" | undefined {
  const lines = listing.split("\n");
  const start = lines.findIndex((line) => mountedAt(line) === mountPath);
  if (start < 0) return undefined;
  const next = lines.findIndex((line, index) => index > start && /^\s*(Mount|Volume|Drive)\(/.test(line));
  const details = lines.slice(start, next < 0 ? undefined : next).map((line) => line.trim());
  if (details.includes("can_eject=1")) return "--eject";
  return details.includes("can_unmount=1") ? "--unmount" : undefined;
}

/**
 * The command that ejects a drive. `gio mount --eject` never finishes for a
 * drive that can only be unmounted, so ask the desktop which kind this is.
 */
export async function linuxEjectCommand(mountPath: string): Promise<string[]> {
  const listing = await new Promise<string>((resolve) => {
    execFile("gio", ["mount", "-li"], { timeout: 5000 }, (error, stdout) => resolve(error ? "" : stdout));
  });
  const action = gioAction(listing, mountPath);
  return action ? ["gio", "mount", action, mountPath] : ["umount", mountPath];
}
