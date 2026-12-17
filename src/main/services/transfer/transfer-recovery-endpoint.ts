import type { ConnectProfile, ConnectionIdentity } from "@shared/sftp/sftp.types";
import {
  type EndpointSecurityPolicy,
  type JournalEndpoint,
  RECOVERABLE_PROTOCOLS,
  type RecoverableProtocol,
  type RecoveryBlock,
  type TransferNotRecoverableReason,
} from "@shared/transfer/transfer-recovery.types";
import { favoriteMatchesProfile, findFavoriteForProfile } from "@shared/favorite/favorite.utils";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { ftpTlsMode } from "@shared/sftp/sftp.utils";

/** Read-only favorites, injected so recovery code never opens the app database itself. */
export interface FavoriteDirectory {
  listFavorites(): Favorite[];
}

/** The part of SessionManager that binding needs. Throws for an unknown session. */
export interface SessionProfiles {
  profileOf(sessionId: string): ConnectProfile;
}

/** What is being queued, as far as recoverability is concerned. */
export type RecoverabilityInput =
  | { operation: "copy"; origin: "selection" | "comparison"; from: EndpointRef; to: EndpointRef }
  | { operation: "move" | "delete" | "editorUpload" };

export type RecoverabilityResult =
  | { recoverable: true; from: JournalEndpoint; to: JournalEndpoint }
  | { recoverable: false; reason: TransferNotRecoverableReason };

export function isRecoverableProtocol(protocol: string): protocol is RecoverableProtocol {
  return (RECOVERABLE_PROTOCOLS as readonly string[]).includes(protocol);
}

/** The security policy a connection runs under; certificate checks default on. */
export function securityPolicyFor(
  protocol: RecoverableProtocol,
  tlsRejectUnauthorized: boolean | undefined,
): EndpointSecurityPolicy {
  if (protocol === "sftp" || protocol === "scp") return { kind: "sshHostKey" };
  if (ftpTlsMode(protocol) !== null) return { kind: "tls", rejectUnauthorized: tlsRejectUnauthorized !== false };
  return { kind: "plaintext" };
}

export function sameSecurityPolicy(a: EndpointSecurityPolicy, b: EndpointSecurityPolicy): boolean {
  if (a.kind === "tls" && b.kind === "tls") return a.rejectUnauthorized === b.rejectUnauthorized;
  return a.kind === b.kind;
}

/** Built field by field, so nothing secret can ride along as Favorite grows. */
function favoriteEndpoint(favorite: Favorite, protocol: RecoverableProtocol): JournalEndpoint {
  return {
    kind: "favorite",
    favoriteId: favorite.id,
    protocol,
    host: favorite.host,
    port: favorite.port,
    username: favorite.username,
    security: securityPolicyFor(protocol, favorite.tlsRejectUnauthorized),
  };
}

type BindResult = { ok: true; endpoint: JournalEndpoint } | { ok: false; reason: TransferNotRecoverableReason };

/**
 * Bind one side of a job to durable identity. A remote side must be a live
 * session on a recoverable protocol whose profile matches a saved favorite
 * (favoriteMatchesProfile) under the same security policy.
 */
function bindEndpoint(ref: EndpointRef, sessions: SessionProfiles, favorites: FavoriteDirectory): BindResult {
  if (ref.kind === "local") return { ok: true, endpoint: { kind: "local" } };
  let profile: ConnectProfile;
  try {
    profile = sessions.profileOf(ref.sessionId);
  } catch {
    return { ok: false, reason: { code: "sessionUnavailable" } };
  }
  const protocol = profile.protocol ?? "sftp";
  if (!isRecoverableProtocol(protocol)) return { ok: false, reason: { code: "unsupportedProtocol", protocol } };
  const favorite = findFavoriteForProfile(favorites.listFavorites(), profile);
  if (!favorite) return { ok: false, reason: { code: "unsavedSession" } };
  const sessionPolicy = securityPolicyFor(protocol, profile.tlsRejectUnauthorized);
  if (!sameSecurityPolicy(sessionPolicy, securityPolicyFor(protocol, favorite.tlsRejectUnauthorized))) {
    return { ok: false, reason: { code: "securityDiffers" } };
  }
  return { ok: true, endpoint: favoriteEndpoint(favorite, protocol) };
}

/**
 * Whether a job can be kept for the next launch, and if so its durable
 * endpoints. Decided once, when the job is queued.
 */
export function assessRecoverability(
  input: RecoverabilityInput,
  sessions: SessionProfiles,
  favorites: FavoriteDirectory,
): RecoverabilityResult {
  if (input.operation !== "copy") {
    return { recoverable: false, reason: { code: "unsupportedOperation", operation: input.operation } };
  }
  if (input.origin === "comparison") return { recoverable: false, reason: { code: "comparisonCopy" } };
  const from = bindEndpoint(input.from, sessions, favorites);
  if (!from.ok) return { recoverable: false, reason: from.reason };
  const to = bindEndpoint(input.to, sessions, favorites);
  if (!to.ok) return { recoverable: false, reason: to.reason };
  return { recoverable: true, from: from.endpoint, to: to.endpoint };
}

function identityOf(endpoint: Extract<JournalEndpoint, { kind: "favorite" }>): ConnectionIdentity {
  return { protocol: endpoint.protocol, host: endpoint.host, port: endpoint.port, username: endpoint.username };
}

/**
 * Why a saved endpoint no longer binds to its favorite, or null when it
 * still does. Never looks for another favorite: a changed or removed
 * favorite blocks recovery rather than redirecting it.
 */
export function endpointBlock(
  endpoint: JournalEndpoint,
  favoritesById: ReadonlyMap<string, Favorite>,
): RecoveryBlock["code"] | null {
  if (endpoint.kind === "local") return null;
  const favorite = favoritesById.get(endpoint.favoriteId);
  if (!favorite) return "favoriteMissing";
  if (!favoriteMatchesProfile(favorite, identityOf(endpoint))) return "identityChanged";
  if (!sameSecurityPolicy(endpoint.security, securityPolicyFor(endpoint.protocol, favorite.tlsRejectUnauthorized))) {
    return "securityChanged";
  }
  return null;
}
