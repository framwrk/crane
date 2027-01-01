import { type PathLib, remotePath } from "../path/path.utils";

/** Longest label accepted for a bookmark. */
export const BOOKMARK_LABEL_MAX = 255;

/** Longest path accepted for a bookmark (macOS PATH_MAX). */
export const BOOKMARK_PATH_MAX = 1024;

function hasControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The dedupe form of a bookmark path, or null when it is not usable: it must
 * be absolute, and `.`/`..` segments are refused rather than resolved, since a
 * remote symlink can make lexical resolution land somewhere else. Repeated and
 * trailing slashes are dropped; case and spelling are kept as given.
 */
export function normalizeBookmarkPath(path: unknown, lib: PathLib = remotePath): string | null {
  if (typeof path !== "string" || !lib.isAbsolute(path) || path.length > BOOKMARK_PATH_MAX) return null;
  if (hasControlChars(path)) return null;
  if (lib.parts(path).some((part) => part === "." || part === "..")) return null;
  return lib.normalize(path);
}

/** The trimmed label, or null when it is empty, too long, or has control characters. */
export function normalizeBookmarkLabel(label: unknown): string | null {
  if (typeof label !== "string") return null;
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > BOOKMARK_LABEL_MAX || hasControlChars(trimmed)) return null;
  return trimmed;
}

/**
 * Whether two S3 starting prefixes name the same key prefix, ignoring
 * surrounding and repeated slashes. A bookmark's S3 pane path is relative to
 * this prefix, so a session started under another one shows other keys.
 */
export function sameS3StartPrefix(a: string | null | undefined, b: string | null | undefined): boolean {
  const canonical = (prefix: string | null | undefined): string =>
    (prefix ?? "")
      .trim()
      .split("/")
      .filter((part) => part !== "")
      .join("/");
  return canonical(a) === canonical(b);
}
