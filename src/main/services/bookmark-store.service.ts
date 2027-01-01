import type { Bookmark, BookmarkAddResult, BookmarkLocation, BookmarkStatus } from "@shared/bookmark/bookmark.types";
import { connectionIdentityFromFavorite, favoriteMatchesProfile } from "@shared/favorite/favorite.utils";
import { getFavorite, listFavorites } from "./favorite-store.service";
import { localPath, remotePath } from "@shared/path/path.utils";
import { normalizeBookmarkLabel, normalizeBookmarkPath } from "@shared/bookmark/bookmark.utils";
import type { ConnectionIdentity } from "@shared/sftp/sftp.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { canonicalRootPrefix } from "./s3/s3-path";
import { getDb } from "./database";
import { randomUUID } from "crypto";

interface Row {
  id: string;
  label: string;
  location: string;
  path: string;
  favorite_id: string | null;
  endpoint: string | null;
  s3_key_prefix: string | null;
  sort_order: number;
  created_at: number;
}

interface ParsedInput {
  label: string;
  location: BookmarkLocation;
  path: string;
  favoriteId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function fail(code: string, message: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(message);
  err.code = code;
  return err;
}

function parseId(value: unknown, what: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw fail("EINVAL", `Invalid ${what} id`);
  return value;
}

function parseLabel(value: unknown): string {
  const label = normalizeBookmarkLabel(value);
  if (label === null) throw fail("EINVAL", "Bookmark name must be 1–255 printable characters");
  return label;
}

function parseInput(input: unknown): ParsedInput {
  if (input === null || typeof input !== "object") throw fail("EINVAL", "Invalid bookmark");
  const raw = input as Record<string, unknown>;
  const label = parseLabel(raw.label);
  const path = normalizeBookmarkPath(raw.path, raw.location === "local" ? localPath : remotePath);
  if (path === null) throw fail("EINVAL", "Bookmark path must be absolute, without . or .. segments");
  if (raw.location === "local") {
    if (raw.favoriteId !== undefined) throw fail("EINVAL", "Local bookmarks do not belong to a favorite");
    return { label, location: "local", path, favoriteId: null };
  }
  if (raw.location === "remote") {
    return { label, location: "remote", path, favoriteId: parseId(raw.favoriteId, "favorite") };
  }
  throw fail("EINVAL", "Bookmark location must be local or remote");
}

/**
 * Bucket-absolute key prefix for an S3 pane path. The pane's `/` is the
 * favorite's starting prefix, so the same pane path means a different key
 * once that prefix changes.
 */
function s3KeyPrefixFor(favorite: Favorite, path: string): string {
  const root = canonicalRootPrefix(favorite.remotePath);
  const rel = path === "/" ? "" : path.slice(1);
  return [root, rel].filter((part) => part !== "").join("/");
}

function parseEndpoint(json: string | null): ConnectionIdentity | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== "object") return null;
    const e = value as Record<string, unknown>;
    if (typeof e.protocol !== "string" || typeof e.host !== "string") return null;
    if (typeof e.port !== "number" || typeof e.username !== "string") return null;
    return value as ConnectionIdentity;
  } catch {
    return null;
  }
}

function statusOf(row: Row, endpoint: ConnectionIdentity | null, favorite: Favorite | undefined): BookmarkStatus {
  if (row.location === "local") return "available";
  if (!favorite) return "favoriteMissing";
  if (!endpoint || !favoriteMatchesProfile(favorite, endpoint)) return "identityChanged";
  if (favorite.protocol === "s3") {
    try {
      if (s3KeyPrefixFor(favorite, row.path) !== row.s3_key_prefix) return "identityChanged";
    } catch {
      return "identityChanged";
    }
  }
  return "available";
}

function fromRow(row: Row, favorite: Favorite | undefined): Bookmark {
  const endpoint = parseEndpoint(row.endpoint);
  return {
    id: row.id,
    label: row.label,
    location: row.location as BookmarkLocation,
    path: row.path,
    ...(row.favorite_id ? { favoriteId: row.favorite_id } : {}),
    ...(endpoint ? { endpoint } : {}),
    ...(row.s3_key_prefix !== null ? { s3KeyPrefix: row.s3_key_prefix } : {}),
    status: statusOf(row, endpoint, favorite),
    sortOrder: row.sort_order,
    createdAt: row.created_at,
  };
}

function rowById(id: string): Row | undefined {
  return getDb().prepare("SELECT * FROM location_bookmarks WHERE id = ?").get(id) as Row | undefined;
}

function bookmarkById(id: string): Bookmark {
  const row = rowById(id);
  if (!row) throw fail("ENOENT", "Bookmark not found");
  return fromRow(row, row.favorite_id ? (getFavorite(row.favorite_id) ?? undefined) : undefined);
}

function targetRow(location: BookmarkLocation, favoriteId: string | null, path: string): Row | undefined {
  return getDb()
    .prepare("SELECT * FROM location_bookmarks WHERE location = ? AND IFNULL(favorite_id, '') = ? AND path = ?")
    .get(location, favoriteId ?? "", path) as Row | undefined;
}

function requireFavorite(id: string): Favorite {
  const favorite = getFavorite(id);
  if (!favorite) throw fail("ENOENT", "Favorite not found");
  return favorite;
}

/** The identity columns a remote bookmark stores for this favorite. */
function snapshotFor(favorite: Favorite, path: string): { endpoint: string; s3KeyPrefix: string | null } {
  let s3KeyPrefix: string | null = null;
  if (favorite.protocol === "s3") {
    try {
      s3KeyPrefix = s3KeyPrefixFor(favorite, path);
    } catch {
      throw fail("EINVAL", "The favorite's S3 starting prefix is invalid");
    }
  }
  return { endpoint: JSON.stringify(connectionIdentityFromFavorite(favorite)), s3KeyPrefix };
}

/** Manual order first; creation order breaks ties. Unknown locations from a newer build are skipped. */
export function listBookmarks(): Bookmark[] {
  const rows = getDb()
    .prepare("SELECT * FROM location_bookmarks ORDER BY sort_order ASC, created_at ASC, id ASC")
    .all() as Row[];
  const favorites = new Map(listFavorites().map((favorite) => [favorite.id, favorite]));
  return rows
    .filter((row) => row.location === "local" || row.location === "remote")
    .map((row) => fromRow(row, row.favorite_id ? favorites.get(row.favorite_id) : undefined));
}

/**
 * Create a bookmark, or return the one that already targets the same
 * (location, favorite, normalized path). The endpoint snapshot is read from
 * the stored favorite, never from the renderer.
 */
export function addBookmark(input: unknown): BookmarkAddResult {
  const parsed = parseInput(input);
  const db = getDb();
  return db.transaction((): BookmarkAddResult => {
    const favorite = parsed.favoriteId ? requireFavorite(parsed.favoriteId) : null;
    const existing = targetRow(parsed.location, parsed.favoriteId, parsed.path);
    if (existing) return { bookmark: fromRow(existing, favorite ?? undefined), created: false };

    const snapshot = favorite ? snapshotFor(favorite, parsed.path) : { endpoint: null, s3KeyPrefix: null };
    const id = randomUUID();
    const { next } = db.prepare("SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM location_bookmarks").get() as {
      next: number;
    };
    db.prepare(
      `INSERT INTO location_bookmarks
         (id, label, location, path, favorite_id, endpoint, s3_key_prefix, sort_order, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      parsed.label,
      parsed.location,
      parsed.path,
      parsed.favoriteId,
      snapshot.endpoint,
      snapshot.s3KeyPrefix,
      next,
      Date.now(),
    );
    return { bookmark: bookmarkById(id), created: true };
  })();
}

export function renameBookmark(id: unknown, label: unknown): Bookmark {
  const bookmarkId = parseId(id, "bookmark");
  const name = parseLabel(label);
  const result = getDb().prepare("UPDATE location_bookmarks SET label = ? WHERE id = ?").run(name, bookmarkId);
  if (result.changes === 0) throw fail("ENOENT", "Bookmark not found");
  return bookmarkById(bookmarkId);
}

/** Deletes only the bookmark: never its favorite, secret, or files. */
export function removeBookmark(id: unknown): void {
  getDb().prepare("DELETE FROM location_bookmarks WHERE id = ?").run(parseId(id, "bookmark"));
}

/** Listed ids take the first positions in that order; the rest keep their relative order after them. */
export function reorderBookmarks(ids: unknown): void {
  if (!Array.isArray(ids)) throw fail("EINVAL", "Bookmark order must be a list of ids");
  const ordered = ids.map((id) => parseId(id, "bookmark"));
  if (new Set(ordered).size !== ordered.length) throw fail("EINVAL", "Bookmark order lists an id twice");
  const db = getDb();
  db.transaction(() => {
    const current = (
      db.prepare("SELECT id FROM location_bookmarks ORDER BY sort_order ASC, created_at ASC, id ASC").all() as {
        id: string;
      }[]
    ).map((row) => row.id);
    const known = new Set(current);
    if (ordered.some((id) => !known.has(id))) throw fail("ENOENT", "Bookmark not found");
    const listed = new Set(ordered);
    const update = db.prepare("UPDATE location_bookmarks SET sort_order = ? WHERE id = ?");
    [...ordered, ...current.filter((id) => !listed.has(id))].forEach((id, index) => update.run(index + 1, id));
  })();
}

/**
 * Point a remote bookmark at a favorite and refresh its identity snapshot.
 * This is the explicit step that clears favoriteMissing or identityChanged.
 */
export function reassignBookmark(id: unknown, favoriteId: unknown): Bookmark {
  const bookmarkId = parseId(id, "bookmark");
  const targetFavoriteId = parseId(favoriteId, "favorite");
  const db = getDb();
  return db.transaction((): Bookmark => {
    const row = rowById(bookmarkId);
    if (!row) throw fail("ENOENT", "Bookmark not found");
    if (row.location !== "remote") throw fail("EINVAL", "Only remote bookmarks belong to a favorite");
    const favorite = requireFavorite(targetFavoriteId);
    const clash = targetRow("remote", targetFavoriteId, row.path);
    if (clash && clash.id !== bookmarkId) throw fail("EEXIST", "That favorite already has a bookmark for this folder");
    const snapshot = snapshotFor(favorite, row.path);
    db.prepare("UPDATE location_bookmarks SET favorite_id = ?, endpoint = ?, s3_key_prefix = ? WHERE id = ?").run(
      targetFavoriteId,
      snapshot.endpoint,
      snapshot.s3KeyPrefix,
      bookmarkId,
    );
    return bookmarkById(bookmarkId);
  })();
}
