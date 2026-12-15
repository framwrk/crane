import { expandHome, localPath, remotePath } from "@shared/path/path.utils";

/**
 * Resolve a typed folder path for navigation. Expands a leading `~` or `~/`
 * on local panes via `getHome`; remote panes normalize without local expansion.
 */
export async function resolveGoToPath(
  target: string,
  backendKind: "local" | "sftp" | "none",
  getHome: () => Promise<string>,
): Promise<string> {
  const trimmed = target.trim();
  if (backendKind === "local") {
    const expanded = trimmed === "~" || trimmed.startsWith("~/") ? expandHome(trimmed, await getHome()) : trimmed;
    return localPath.normalize(expanded);
  }
  return remotePath.normalize(trimmed);
}
