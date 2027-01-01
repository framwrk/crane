import type { Bookmark } from "@shared/bookmark/bookmark.types";
import type { ConnectionIdentity } from "@shared/sftp/sftp.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { platform } from "@shared/platform/platform.utils";

/** Non-secret endpoint text, such as "SFTP alice@example.test:22" or "S3 photos". */
export function endpointText(identity: ConnectionIdentity): string {
  const protocol = (identity.protocol ?? "sftp").toUpperCase();
  if (identity.protocol === "s3") return `S3 ${identity.s3?.bucket ?? identity.host}`;
  const share = identity.protocol === "smb" && identity.smb?.share ? `/${identity.smb.share}` : "";
  const user = identity.username ? `${identity.username}@` : "";
  return `${protocol} ${user}${identity.host}:${identity.port}${share}`;
}

/**
 * The connection a bookmark row names: "This Mac", its favorite's current name,
 * or the endpoint it was saved on when that favorite is gone.
 */
export function bookmarkConnectionName(bookmark: Bookmark, favorites: readonly Favorite[]): string {
  if (bookmark.location === "local") return platform.computerLabel;
  const favorite = favorites.find((f) => f.id === bookmark.favoriteId);
  if (favorite) return favorite.name;
  return bookmark.endpoint ? endpointText(bookmark.endpoint) : "Deleted favorite";
}

/** Why a bookmark cannot open, for its row and dialog; null when it can. */
export function bookmarkProblem(bookmark: Bookmark): string | null {
  if (bookmark.status === "favoriteMissing") return "Its favorite was deleted. Reassign or remove it.";
  if (bookmark.status === "identityChanged") {
    return "Its favorite now points at a different server. Reassign it before opening.";
  }
  return null;
}

/** Label suggested for a new bookmark: the folder name, or `rootName` at "/". */
export function defaultBookmarkLabel(path: string, rootName: string): string {
  const parts = path.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? rootName;
}

/** The ids with `id` moved one place up (-1) or down (1); null when it cannot move. */
export function moveBookmarkIds(ids: readonly string[], id: string, delta: -1 | 1): string[] | null {
  const from = ids.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= ids.length) return null;
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

/** The ids after dragging index `from` onto row `target`: it lands before the target row. */
export function dropBookmarkIds(ids: readonly string[], from: number, target: number): string[] | null {
  if (from === target || from < 0 || from >= ids.length || target < 0 || target > ids.length) return null;
  const next = [...ids];
  const [moved] = next.splice(from, 1);
  next.splice(target > from ? target - 1 : target, 0, moved);
  return next.every((value, i) => value === ids[i]) ? null : next;
}
