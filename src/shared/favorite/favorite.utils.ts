import type { ConnectProfile } from "../sftp/sftp.types";
import type { Favorite } from "./favorite.types";

/**
 * Error codes are dropped when an Error crosses the context bridge, so the
 * missing-secret state is recognized by the app-owned message the main
 * favorites handler uses. Keep these strings in sync with ipc/favorite.ts.
 */
const MISSING_SECRET_MESSAGES = [
  "No stored password for this favorite",
  "Enter S3 credentials for this favorite",
  "Favorite has no private key path",
];

export function isMissingSecretError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string };
  return e.code === "ENOSECRET" || MISSING_SECRET_MESSAGES.includes(e.message ?? "");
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
