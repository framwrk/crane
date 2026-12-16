import type { Favorite, FavoriteInput, FavoriteSecret } from "@shared/favorite/favorite.types";
import {
  type PaneBackend,
  type PaneId,
  beginConnection,
  closeQuickConnect,
  connectionTargetPane,
  dismissConnectionToast,
  endConnection,
  getState,
  invokeOrToast,
  isCurrentConnection,
  linkPaneFavorite,
  loadBookmarks,
  navigate,
  openQuickConnect,
  pushToast,
  setActive,
  setBackend,
  setFavoriteSavePending,
  setFavoriteSaving,
  setFavorites,
} from "./pane.store";
import { closeIfCancelled, dropIfCancelled, rememberLeftLocalPane } from "./sftp.store";
import { connectionIdentityFromFavorite, favoriteMatchesProfile, isMissingSecretError } from "@shared/favorite/favorite.utils";
import { expandHome } from "@shared/path/path.utils";
import { paneHostLabel } from "../lib/pane-host.utils";

export async function loadFavorites(): Promise<void> {
  try {
    setFavorites(await window.crane.favorites.list());
  } catch (err) {
    pushToast((err as Error).message);
  }
  // A favorite edit or delete changes which bookmarks can open.
  await loadBookmarks();
}

export async function saveFavorite(input: FavoriteInput, secret?: FavoriteSecret | null): Promise<Favorite | null> {
  try {
    const saved = await window.crane.favorites.save(input, secret);
    await loadFavorites();
    return saved;
  } catch (err) {
    pushToast((err as Error).message);
    return null;
  }
}

/** Live sessions with a save in flight; a second click in the same burst is ignored. */
const savingSessions = new Set<string>();

/**
 * The header star shows only for a connected remote pane whose connection is
 * not already a Favorite by the same-connection rule. It deliberately ignores
 * favoriteId: editing a Favorite so it no longer matches brings the star back.
 * It also waits while the pane's connect flow is still saving Save as Favorite.
 */
export function shouldShowAddFavorite(
  backend: PaneBackend,
  favorites: readonly Favorite[],
  favoriteSavePending = false,
): boolean {
  if (backend.kind !== "sftp" || backend.status !== "connected" || favoriteSavePending) return false;
  return !favorites.some((favorite) => favoriteMatchesProfile(favorite, backend.identity));
}

/**
 * The Pane header's gate: the same-connection rule plus the connect flow's
 * save gate for that pane. Required inputs keep the gate from being dropped.
 */
export function paneAddFavoriteVisible(
  backend: PaneBackend,
  favorites: readonly Favorite[],
  favoriteSavePanes: ReadonlySet<PaneId>,
  paneId: PaneId,
): boolean {
  return shouldShowAddFavorite(backend, favorites, favoriteSavePanes.has(paneId));
}

/** Save the active connection as a Favorite; the secret stays in main. */
export async function addPaneToFavorites(paneId: PaneId): Promise<boolean> {
  const backend = getState().panes[paneId].backend;
  if (backend.kind !== "sftp" || backend.status !== "connected") return false;
  const { sessionId } = backend;
  if (savingSessions.has(sessionId)) return false;

  savingSessions.add(sessionId);
  setFavoriteSaving(sessionId, true);
  try {
    const { favorite, created } = await window.crane.favorites.saveSession(sessionId, backend.startLocalPath);
    linkPaneFavorite(sessionId, favorite.id);
    await loadFavorites();
    if (created) pushToast(`Added “${favorite.name}” to Favorites`, "info");
    return true;
  } catch (err) {
    pushToast(`Couldn’t add to Favorites: ${(err as Error).message}`);
    return false;
  } finally {
    savingSessions.delete(sessionId);
    setFavoriteSaving(sessionId, false);
  }
}

/**
 * After a successful star save the star unmounts, so focus moves to More when
 * it had focus. A failed save leaves focus on the still-visible star.
 */
export function focusAfterFavoriteSave(saved: boolean, starHadFocus: boolean, more: HTMLButtonElement | null): void {
  if (saved && starHadFocus) more?.focus();
}

/**
 * Run a connect flow and its optional Save as Favorite as one unit. While the
 * save is pending the pane's header star stays hidden, so the same connection
 * cannot be added twice from the connect dialog. The gate clears on success,
 * on a connect error, and after a failed save.
 */
export async function connectWithFavoriteSave(
  paneId: PaneId,
  connect: () => Promise<void>,
  save: (() => Promise<Favorite | null>) | null,
): Promise<void> {
  if (save) setFavoriteSavePending(paneId, true);
  try {
    await connect();
    if (save) {
      const saved = await save();
      if (saved) pushToast(`Added “${saved.name}” to Favorites`, "info");
    }
  } finally {
    if (save) setFavoriteSavePending(paneId, false);
  }
}

export async function removeFavorite(id: string): Promise<void> {
  try {
    await window.crane.favorites.remove(id);
  } catch (err) {
    pushToast((err as Error).message);
  }
  await loadFavorites();
}

export async function reorderFavorites(ids: string[]): Promise<void> {
  try {
    await window.crane.favorites.reorder(ids);
  } catch (err) {
    pushToast((err as Error).message);
  }
  await loadFavorites();
}

/** Pane chip host for a favorite, matching the connected pane's chip. */
export function favoriteHostLabel(favorite: Favorite): string {
  return paneHostLabel(
    favorite.host,
    favorite.protocol === "s3"
      ? { bucket: favorite.s3Bucket }
      : favorite.protocol === "smb"
        ? { share: favorite.smbShare }
        : {},
  );
}

/** The connected pane backend for a session opened from `favorite` (as main returned it). */
export function favoriteBackend(favorite: Favorite, sessionId: string): PaneBackend {
  return {
    kind: "sftp",
    protocol: favorite.protocol,
    sessionId,
    host: favorite.host,
    username: favorite.username,
    favoriteId: favorite.id,
    identity: connectionIdentityFromFavorite(favorite),
    ...(favorite.localPath ? { startLocalPath: favorite.localPath } : {}),
    status: "connected",
    ...(favorite.protocol === "s3"
      ? {
          s3: {
            bucket: favorite.s3Bucket ?? favorite.host,
            ...(favorite.s3Endpoint ? { endpoint: favorite.s3Endpoint } : {}),
            region: favorite.s3Region ?? "",
            ...(favorite.remotePath ? { prefix: favorite.remotePath } : {}),
          },
        }
      : {}),
    ...(favorite.protocol === "smb" && favorite.smbShare ? { smbShare: favorite.smbShare } : {}),
  };
}

/** Connect a pane using the favorite's stored secret (main-side). */
export async function connectFavorite(favoriteId: string, paneId: PaneId = "right"): Promise<void> {
  const favorite = getState().favorites.find((f) => f.id === favoriteId);
  if (!favorite) return;
  const attemptId = beginConnection({
    paneId,
    label: favorite.name,
    host: favoriteHostLabel(favorite),
    protocol: favorite.protocol,
    favoriteId,
  });
  if (!attemptId) {
    const pending = getState().connecting;
    pushToast(`Connecting to ${pending?.label ?? "another server"} — wait for it to finish`, "info");
    return;
  }
  const previousBackend = getState().panes[paneId].backend;
  if (paneId === "left" && previousBackend.kind === "local") rememberLeftLocalPane();
  let needsSecret = false;
  try {
    const result = await window.crane.favorites.connect(favoriteId, attemptId);
    await dropIfCancelled(attemptId, result.sessionId);
    if (previousBackend.kind === "sftp" && previousBackend.sessionId !== result.sessionId) {
      try {
        await window.crane.sftp.disconnect(previousBackend.sessionId);
      } catch {
        // The favorite connected successfully, so stale cleanup must not block it.
      }
    }
    setBackend(paneId, favoriteBackend(result.favorite, result.sessionId));
    setActive(paneId);
    dismissConnectionToast();
    await navigate(paneId, result.initialPath, "replace");
    await closeIfCancelled(attemptId, paneId);
    closeQuickConnect();
    if (paneId === "right" && result.favorite.localPath && getState().panes.left.backend.kind === "local") {
      await navigate("left", expandHome(result.favorite.localPath, await window.crane.fs.homeDir()));
    }
    await loadFavorites();
  } catch (err) {
    const e = err as Error & { code?: string };
    if (!isCurrentConnection(attemptId)) {
      // The user asked for this; nothing to report.
    } else if (isMissingSecretError(err)) {
      needsSecret = true;
    } else {
      pushToast(e.message);
    }
  } finally {
    endConnection(attemptId);
  }
  if (needsSecret) {
    openQuickConnect(favorite, paneId);
    pushToast(favorite.protocol === "s3" ? "Enter S3 credentials to connect" : "Enter the password to connect", "info");
  }
}

/**
 * Connect a favorite from the sidebar. A live server in the right pane means
 * the favorite replaces the selected pane; otherwise it takes the right pane.
 */
export async function requestFavoriteConnection(favoriteId: string): Promise<void> {
  if (!getState().favorites.some((f) => f.id === favoriteId)) return;
  await connectFavorite(favoriteId, connectionTargetPane());
}

export async function favoriteContextMenu(favorite: Favorite): Promise<"edit" | null> {
  const choice = await invokeOrToast(
    window.crane.ui.contextMenu([
      { id: "connect", label: "Connect" },
      { type: "separator" },
      { id: "edit", label: "Edit…" },
      { id: "remove", label: "Delete" },
    ]),
    "Couldn't open menu",
  );
  switch (choice) {
    case "connect":
      void requestFavoriteConnection(favorite.id);
      return null;
    case "edit":
      return "edit";
    case "remove":
      void removeFavorite(favorite.id);
      return null;
  }
  return null;
}
