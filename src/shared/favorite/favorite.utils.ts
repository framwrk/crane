import type { ConnectProfile } from "../sftp/sftp.types";
import type { Favorite } from "./favorite.types";

/**
 * Error codes are dropped when an Error crosses the context bridge, so both
 * the main handler and the renderer fallback use these app-owned messages.
 */
export const MISSING_SECRET_MESSAGES = {
  password: "No stored password for this favorite",
  s3: "Enter S3 credentials for this favorite",
  key: "Favorite has no private key path",
} as const;

const MISSING_SECRET_VALUES: readonly string[] = Object.values(MISSING_SECRET_MESSAGES);

export function isMissingSecretError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string };
  return e.code === "ENOSECRET" || MISSING_SECRET_VALUES.includes(e.message ?? "");
}

/** One custom label colour rule for main and renderer: `#rgb`/`#rrggbb`, optional #, any case. */
export function normalizeHexColor(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const digits = value.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{3}$|^[0-9a-f]{6}$/i.test(digits)) return null;
  const full = digits.length === 3 ? [...digits].map((d) => d + d).join("") : digits;
  return `#${full.toLowerCase()}`;
}

/**
 * Whether a submitted connection still identifies the same saved favorite.
 * Secrets are excluded: this is what lets a seeded favorite keep its sidebar
 * marker after the user supplies a password that was not stored.
 */
export function favoriteMatchesProfile(favorite: Favorite, profile: ConnectProfile): boolean {
  const protocol = profile.protocol ?? "sftp";
  if (protocol !== favorite.protocol) return false;
  if (favorite.host !== profile.host || favorite.port !== profile.port || favorite.username !== profile.username) {
    return false;
  }

  if (favorite.protocol === "s3") {
    if ((favorite.s3Bucket ?? favorite.host) !== (profile.s3?.bucket ?? "")) return false;
    if ((favorite.s3Endpoint ?? "") !== (profile.s3?.endpoint ?? "")) return false;
    if ((favorite.s3Region ?? "") !== (profile.s3?.region ?? "")) return false;
  }

  if (favorite.protocol === "smb") {
    if ((favorite.smbShare ?? "") !== (profile.smb?.share ?? "")) return false;
    if ((favorite.smbDomain ?? "") !== (profile.smb?.domain ?? "")) return false;
  }

  if (favorite.protocol === "webdav" || favorite.protocol === "webdavs") {
    if ((favorite.webdavRoot ?? "") !== (profile.webdav?.root ?? "")) return false;
  }

  return true;
}
