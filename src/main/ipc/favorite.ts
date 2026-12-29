import * as store from "../services/favorite-store.service";
import { ADD_TO_FAVORITES_MESSAGES, MISSING_SECRET_MESSAGES } from "@shared/favorite/favorite.utils";
import type { ConnectProfile, ConnectResult } from "@shared/sftp/sftp.types";
import type { Favorite, FavoriteInput, FavoriteSecret } from "@shared/favorite/favorite.types";
import { isSsh, isWebDav, verifiesTls } from "@shared/sftp/sftp.utils";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { parseS3Secret } from "../services/s3/s3-secret";
import { readSecret } from "../services/secrets";
import { saveSessionAsFavorite } from "../services/favorite-from-session";
import { sessionManager } from "./sftp";

/**
 * The connect profile for a saved favorite, with its stored secret. A
 * `oneTimeSecret` (password, or key passphrase) stands in for a missing or
 * refused stored one for this connection only; it is never saved.
 */
export function favoriteProfile(favorite: Favorite, oneTimeSecret?: string): ConnectProfile {
  const id = favorite.id;
  let profile: ConnectProfile;
  if (favorite.authMethod === "s3") {
    if (favorite.protocol !== "s3") {
      const err: NodeJS.ErrnoException = new Error("S3 credentials are only available for S3 favorites");
      err.code = "EINVAL";
      throw err;
    }
    const region = favorite.s3Region;
    const bucket = favorite.s3Bucket;
    if (!region || !bucket) {
      const err: NodeJS.ErrnoException = new Error("S3 region and bucket are required");
      err.code = "EINVAL";
      throw err;
    }
    const secret = favorite.secretStored ? parseS3Secret(readSecret(id)) : null;
    if (!secret) {
      const err: NodeJS.ErrnoException = new Error(MISSING_SECRET_MESSAGES.s3);
      err.code = "ENOSECRET";
      throw err;
    }
    profile = {
      protocol: "s3",
      host: favorite.host,
      port: favorite.port,
      username: favorite.username,
      auth: {
        method: "s3",
        secretAccessKey: secret.secretAccessKey,
        ...(secret.sessionToken ? { sessionToken: secret.sessionToken } : {}),
      },
      s3: {
        ...(favorite.s3Preset ? { preset: favorite.s3Preset } : {}),
        ...(favorite.s3Endpoint ? { endpoint: favorite.s3Endpoint } : {}),
        region,
        bucket,
        forcePathStyle: favorite.s3ForcePathStyle,
      },
      ...(favorite.remotePath ? { remotePath: favorite.remotePath } : {}),
    };
  } else if (favorite.authMethod === "agent") {
    if (!isSsh(favorite.protocol)) throw new Error("SSH agent authentication is only available for SFTP and SCP");
    profile = {
      protocol: favorite.protocol,
      host: favorite.host,
      port: favorite.port,
      username: favorite.username,
      auth: { method: "agent" },
      ...(favorite.remotePath ? { remotePath: favorite.remotePath } : {}),
    };
  } else {
    const secret = oneTimeSecret ?? (favorite.secretStored ? readSecret(id) : null);
    if (favorite.authMethod === "password") {
      if (secret == null) {
        const err: NodeJS.ErrnoException = new Error(MISSING_SECRET_MESSAGES.password);
        err.code = "ENOSECRET";
        throw err;
      }
      profile = {
        protocol: favorite.protocol,
        host: favorite.host,
        port: favorite.port,
        username: favorite.username,
        auth: { method: "password", password: secret },
        ...(verifiesTls(favorite.protocol) ? { tlsRejectUnauthorized: favorite.tlsRejectUnauthorized !== false } : {}),
        ...(favorite.protocol === "smb"
          ? { smb: { share: favorite.smbShare ?? "", ...(favorite.smbDomain ? { domain: favorite.smbDomain } : {}) } }
          : {}),
        ...(isWebDav(favorite.protocol) && favorite.webdavRoot ? { webdav: { root: favorite.webdavRoot } } : {}),
        ...(favorite.remotePath ? { remotePath: favorite.remotePath } : {}),
      };
    } else {
      if (!isSsh(favorite.protocol)) throw new Error("FTP, FTPS, SMB, and WebDAV favorites require password authentication");
      if (!favorite.privateKeyPath) {
        const err: NodeJS.ErrnoException = new Error(MISSING_SECRET_MESSAGES.key);
        err.code = "ENOSECRET";
        throw err;
      }
      profile = {
        protocol: favorite.protocol,
        host: favorite.host,
        port: favorite.port,
        username: favorite.username,
        auth: {
          method: "key",
          keyPath: favorite.privateKeyPath,
          ...(secret ? { passphrase: secret } : {}),
        },
        ...(favorite.remotePath ? { remotePath: favorite.remotePath } : {}),
      };
    }
  }

  return profile;
}

async function connectFavorite(id: string, attemptId?: string): Promise<ConnectResult & { favorite: Favorite }> {
  const favorite = store.getFavorite(id);
  if (!favorite) throw new Error("Favorite not found");
  const profile = favoriteProfile(favorite);
  const result = await sessionManager.connect(profile, attemptId);
  store.touchLastUsed(id);
  return { ...result, favorite: store.getFavorite(id) ?? favorite };
}

async function testConnection(profile: ConnectProfile): Promise<void> {
  const { sessionId } = await sessionManager.connect(profile);
  sessionManager.disconnect(sessionId);
}

function sessionClosed(): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(ADD_TO_FAVORITES_MESSAGES.sessionClosed);
  err.code = "ENOSESSION";
  return err;
}

/** The profile (with its secret) stays in main; the renderer receives a Favorite. */
function saveLiveSession(sessionId: string, localPath?: string): { favorite: Favorite; created: boolean } {
  if (typeof sessionId !== "string" || !sessionId) throw sessionClosed();
  let profile: ConnectProfile;
  try {
    profile = sessionManager.profileOf(sessionId);
  } catch {
    throw sessionClosed();
  }
  return saveSessionAsFavorite(profile, localPath);
}

export function registerFavoriteHandlers(): void {
  handle(ipcContract.favorites.list, () => store.listFavorites());
  handle(ipcContract.favorites.save, (input: FavoriteInput, secret?: FavoriteSecret | null) =>
    store.saveFavorite(input, secret),
  );
  handle(ipcContract.favorites.remove, (id: string) => store.removeFavorite(id));
  handle(ipcContract.favorites.reorder, (ids: string[]) => store.reorderFavorites(ids));
  handle(ipcContract.favorites.connect, connectFavorite);
  handle(ipcContract.favorites.test, testConnection);
  handle(ipcContract.favorites.saveSession, saveLiveSession);
}
