import type { ConnectProfile, ConnectionIdentity } from "../sftp/sftp.types";
import type { Favorite, FavoriteInput } from "./favorite.types";
import { isWebDav, verifiesTls } from "../sftp/sftp.utils";
import { findS3Preset } from "../s3/s3-presets";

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
export function favoriteMatchesProfile(favorite: Favorite, profile: ConnectionIdentity): boolean {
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

/** App-owned text for a save that arrives after its live session has gone. */
export const ADD_TO_FAVORITES_MESSAGES = {
  sessionClosed: "The connection has closed",
} as const;

function endpointHost(endpoint: string): string | null {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `https://${endpoint}`);
    return url.host || null;
  } catch {
    return null;
  }
}

/**
 * The Save-as-Favorite input for a live connect profile, with an empty name:
 * default name, no label color, no note. Never reads the secret fields; the
 * main process builds the secret separately.
 */
export function favoriteInputFromProfile(profile: ConnectProfile, localPath?: string): FavoriteInput {
  const startLocalPath = typeof localPath === "string" ? localPath.trim() : "";
  const local = startLocalPath ? { localPath: startLocalPath } : {};
  const protocol = profile.protocol ?? "sftp";

  if (protocol === "s3") {
    const s3 = profile.s3;
    const preset = findS3Preset(s3?.preset);
    const providerLabel = preset?.label ?? (s3?.endpoint ? (endpointHost(s3.endpoint) ?? s3.endpoint) : "AWS");
    return {
      name: `${s3?.bucket ?? profile.host} (${providerLabel})`,
      protocol: "s3",
      host: profile.host,
      port: profile.port,
      username: profile.username,
      authMethod: "s3",
      ...(s3?.endpoint ? { s3Endpoint: s3.endpoint } : {}),
      s3Region: s3?.region ?? "",
      s3Bucket: s3?.bucket ?? profile.host,
      s3ForcePathStyle: s3?.forcePathStyle === true,
      ...(s3?.preset ? { s3Preset: s3.preset } : {}),
      ...(profile.remotePath ? { remotePath: profile.remotePath } : {}),
      ...local,
      colorLabel: "none",
    };
  }

  const authMethod = profile.auth.method === "key" || profile.auth.method === "agent" ? profile.auth.method : "password";
  return {
    name: `${profile.username}@${profile.host}`,
    protocol,
    host: profile.host,
    port: profile.port,
    username: profile.username,
    authMethod,
    ...(authMethod === "key" && profile.auth.method === "key" ? { privateKeyPath: profile.auth.keyPath } : {}),
    ...(verifiesTls(protocol) && profile.tlsRejectUnauthorized !== undefined
      ? { tlsRejectUnauthorized: profile.tlsRejectUnauthorized }
      : {}),
    ...(protocol === "smb"
      ? { smbShare: profile.smb?.share ?? "", ...(profile.smb?.domain ? { smbDomain: profile.smb.domain } : {}) }
      : {}),
    ...(isWebDav(protocol) && profile.webdav?.root ? { webdavRoot: profile.webdav.root } : {}),
    ...(profile.remotePath ? { remotePath: profile.remotePath } : {}),
    ...local,
    colorLabel: "none",
  };
}
