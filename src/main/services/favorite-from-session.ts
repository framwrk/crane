import * as store from "./favorite-store.service";
import type { AuthSpec, ConnectProfile } from "@shared/sftp/sftp.types";
import type { Favorite, FavoriteSecret } from "@shared/favorite/favorite.types";
import { favoriteInputFromProfile, favoriteMatchesProfile } from "@shared/favorite/favorite.utils";

/**
 * The secret Save as Favorite would have stored for this auth method.
 * Agent connections store none, and a key without a passphrase stores none.
 */
export function favoriteSecretFromAuth(auth: AuthSpec): FavoriteSecret | undefined {
  if (auth.method === "password") return auth.password;
  if (auth.method === "key") return auth.passphrase;
  if (auth.method === "s3") {
    return {
      secretAccessKey: auth.secretAccessKey,
      ...(auth.sessionToken ? { sessionToken: auth.sessionToken } : {}),
    };
  }
  return undefined;
}

/**
 * Save a live connection as a Favorite, reusing the existing same-connection
 * rule so two clicks (or two panes) create at most one row. Synchronous: the
 * store and the encrypted secret write are synchronous, so nothing can
 * interleave between the match check and the insert.
 */
export function saveSessionAsFavorite(profile: ConnectProfile, localPath: unknown): { favorite: Favorite; created: boolean } {
  const existing = store.listFavorites().find((favorite) => favoriteMatchesProfile(favorite, profile));
  if (existing) return { favorite: existing, created: false };

  const startLocalPath = typeof localPath === "string" ? localPath : undefined;
  const favorite = store.saveFavorite(favoriteInputFromProfile(profile, startLocalPath), favoriteSecretFromAuth(profile.auth));
  return { favorite, created: true };
}
