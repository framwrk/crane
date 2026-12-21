import type { Favorite, FavoriteInput } from "@shared/favorite/favorite.types";
import type { Bookmark } from "@shared/bookmark/bookmark.types";

/**
 * Fields that decide where a favorite's stored password or passphrase is
 * sent, or how safely. An agent edit that changes any of them clears the
 * stored secret, so an agent can't point a saved password at another server.
 */
const ENDPOINT_FIELDS = [
  "protocol",
  "host",
  "port",
  "username",
  "authMethod",
  "privateKeyPath",
  "tlsRejectUnauthorized",
  "s3Endpoint",
  "s3Region",
  "s3Bucket",
  "s3Preset",
  "s3ForcePathStyle",
  "smbShare",
  "smbDomain",
  "webdavRoot",
] as const satisfies readonly (keyof Favorite & keyof FavoriteInput)[];

function normalized(value: unknown): unknown {
  if (value === "" || value === null) return undefined;
  return value;
}

export function endpointChanged(before: Favorite, after: FavoriteInput): boolean {
  return ENDPOINT_FIELDS.some((field) => {
    const was = normalized(before[field]);
    const now = normalized(after[field]);
    if (field === "tlsRejectUnauthorized") return (was !== false) !== (now !== false);
    if (field === "s3ForcePathStyle") return (was === true) !== (now === true);
    return was !== now;
  });
}

/** A saved favorite as save input; the hidden flag is left out so a save keeps it. */
export function favoriteToInput(favorite: Favorite): FavoriteInput {
  const input: Partial<Favorite> = { ...favorite };
  delete input.secretStored;
  delete input.sortOrder;
  delete input.createdAt;
  delete input.lastUsedAt;
  delete input.hiddenFromAgents;
  return input as FavoriteInput;
}

/** The fields an agent may set on a favorite. Never a secret, never the hidden flag. */
export type AgentFavoriteFields = Partial<Omit<FavoriteInput, "id" | "hiddenFromAgents">>;

/**
 * The save an agent's create or edit becomes. An edit applies the agent's
 * fields over the saved favorite; `clearSecret` is true when the edit moves
 * a stored secret to a different endpoint.
 */
export function agentFavoriteSave(
  existing: Favorite | null,
  fields: AgentFavoriteFields,
): { input: FavoriteInput; clearSecret: boolean } {
  const allowed: AgentFavoriteFields = { ...fields };
  delete (allowed as { hiddenFromAgents?: unknown }).hiddenFromAgents;
  delete (allowed as { id?: unknown }).id;
  if (!existing) {
    const { name, protocol, host, port, username, authMethod } = allowed;
    if (!name || !protocol || host === undefined || port === undefined || username === undefined || !authMethod) {
      throw new Error("A new favorite needs name, protocol, host, port, username and authMethod.");
    }
    return {
      input: { ...allowed, name, protocol, host, port, username, authMethod, colorLabel: allowed.colorLabel ?? "none" },
      clearSecret: false,
    };
  }
  const input: FavoriteInput = { ...favoriteToInput(existing), ...allowed, id: existing.id };
  return { input, clearSecret: existing.secretStored && endpointChanged(existing, input) };
}

/**
 * Apply an agent's order to the items it can see. Hidden items keep their
 * slots; `visibleIds` must name every visible item exactly once.
 */
export function mergeVisibleOrder(
  allIds: readonly string[],
  visible: ReadonlySet<string>,
  visibleIds: readonly string[],
): string[] {
  const expected = allIds.filter((id) => visible.has(id));
  if (visibleIds.length !== expected.length || new Set(visibleIds).size !== visibleIds.length) {
    throw new Error("The order must list every item exactly once.");
  }
  if (!visibleIds.every((id) => visible.has(id))) throw new Error("The order names an item that doesn't exist.");
  let next = 0;
  return allIds.map((id) => (visible.has(id) ? visibleIds[next++] : id));
}

/** Local bookmarks, and remote ones whose favorite isn't hidden. */
export function bookmarkVisible(bookmark: Bookmark, isHiddenFavorite: (id: string) => boolean): boolean {
  return bookmark.location === "local" || !bookmark.favoriteId || !isHiddenFavorite(bookmark.favoriteId);
}
