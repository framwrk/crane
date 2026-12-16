import {
  type AppState,
  type PaneBackend,
  type PaneId,
  beginConnection,
  connectionTargetPane,
  dismissConnectionToast,
  endConnection,
  getState,
  isCurrentConnection,
  isModalOpen,
  navigate,
  openQuickConnect,
  pushToast,
  setActive,
  setBackend,
} from "./pane.store";
import { dropIfCancelled, rememberLeftLocalPane } from "./sftp.store";
import { favoriteBackend, favoriteHostLabel } from "./favorite.store";
import { favoriteMatchesProfile, isMissingSecretError } from "@shared/favorite/favorite.utils";
import type { Bookmark } from "@shared/bookmark/bookmark.types";
import type { DirListing } from "@shared/fs/fs.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { openSidebarLocation } from "./local-pane.store";
import { sameS3StartPrefix } from "@shared/bookmark/bookmark.utils";
import { sidebarClickTarget } from "../lib/local-pane.utils";

const PANES: readonly PaneId[] = ["left", "right"];

/**
 * The saved favorite a remote bookmark may connect through, or null when the
 * favorite is gone or no longer names the endpoint the bookmark was saved on.
 * Main reports the same verdict as `status`; this re-checks the renderer's
 * current favorites so a stale bookmark list cannot route anywhere new.
 */
function bookmarkFavorite(bookmark: Bookmark, favorites: readonly Favorite[]): Favorite | null {
  if (bookmark.location !== "remote" || bookmark.status !== "available") return null;
  if (!bookmark.favoriteId || !bookmark.endpoint) return null;
  const favorite = favorites.find((f) => f.id === bookmark.favoriteId);
  if (!favorite || !favoriteMatchesProfile(favorite, bookmark.endpoint)) return null;
  return favorite;
}

/**
 * Whether a live pane is a session of `favorite`: connected, opened from this
 * favorite (or from Quick Connect with no favorite at all), and with an
 * identity the favorite still matches. A same-host session for another user,
 * share, bucket or root never qualifies, whatever favorite id it carries.
 */
function paneServesFavorite(backend: PaneBackend, favorite: Favorite): boolean {
  if (backend.kind !== "sftp" || backend.status !== "connected") return false;
  if (backend.favoriteId !== undefined && backend.favoriteId !== favorite.id) return false;
  if (!favoriteMatchesProfile(favorite, backend.identity)) return false;
  // S3 pane paths are relative to the session's starting prefix.
  if (favorite.protocol === "s3" && !sameS3StartPrefix(backend.s3?.prefix, favorite.remotePath)) return false;
  return true;
}

/**
 * The connected pane a remote bookmark navigates in place, or null when it
 * needs a new connection. The active pane wins when both panes qualify.
 */
export function bookmarkReusePane(bookmark: Bookmark, state: AppState = getState()): PaneId | null {
  const favorite = bookmarkFavorite(bookmark, state.favorites);
  if (!favorite) return null;
  const order: PaneId[] = [state.active, ...PANES.filter((id) => id !== state.active)];
  return order.find((id) => paneServesFavorite(state.panes[id].backend, favorite)) ?? null;
}

/**
 * Local bookmarks use local sidebar routing, except that they never offer to
 * disconnect a server: with both panes remote they are unavailable.
 */
export function canOpenLocalBookmark(state: AppState = getState()): boolean {
  const target = sidebarClickTarget({ panes: state.panes, active: state.active, connecting: state.connecting !== null });
  return target.kind !== "confirm";
}

/**
 * Open a bookmark. Resolves true only when a pane now shows the bookmarked
 * folder. Every failure leaves both panes as they were: a missing folder on a
 * reused session keeps its listing with the error, and a new connection is
 * dropped unless its first listing of the bookmark succeeds.
 */
export async function openBookmark(bookmark: Bookmark): Promise<boolean> {
  if (isModalOpen()) return false;
  if (bookmark.location === "local") return openLocalBookmark(bookmark);

  const favorite = bookmarkFavorite(bookmark, getState().favorites);
  if (!favorite) {
    pushToast(
      bookmark.status === "identityChanged"
        ? `“${bookmark.label}” points at a changed favorite. Reassign it before opening.`
        : `“${bookmark.label}” has no saved connection. Reassign or remove it.`,
    );
    return false;
  }

  const reuse = bookmarkReusePane(bookmark);
  if (reuse) {
    setActive(reuse);
    return navigate(reuse, bookmark.path);
  }
  return connectBookmark(bookmark, favorite, connectionTargetPane());
}

async function openLocalBookmark(bookmark: Bookmark): Promise<boolean> {
  if (!canOpenLocalBookmark()) {
    pushToast(`Disconnect a server to open “${bookmark.label}” on this Mac`, "info");
    return false;
  }
  await openSidebarLocation(bookmark.path, bookmark.label);
  const id = getState().active;
  const pane = getState().panes[id];
  return pane.backend.kind === "local" && pane.cwd === bookmark.path && pane.error === null;
}

/** A pane's live identity, for noticing that it changed while a connection opened. */
function paneKey(backend: PaneBackend): string {
  return backend.kind === "sftp" ? `sftp:${backend.sessionId}` : backend.kind;
}

/**
 * Connect the bookmark's favorite and list the bookmarked folder before the
 * target pane changes. Unlike a favorite connect, the other pane keeps its
 * folder: the favorite's local startup path is not applied.
 */
async function connectBookmark(bookmark: Bookmark, favorite: Favorite, paneId: PaneId): Promise<boolean> {
  const attemptId = beginConnection({
    paneId,
    label: favorite.name,
    host: favoriteHostLabel(favorite),
    protocol: favorite.protocol,
    favoriteId: favorite.id,
  });
  if (!attemptId) {
    const pending = getState().connecting;
    pushToast(`Connecting to ${pending?.label ?? "another server"} — wait for it to finish`, "info");
    return false;
  }

  const previousKey = paneKey(getState().panes[paneId].backend);
  let sessionId: string | null = null;
  let needsSecret = false;
  const dropSession = async (): Promise<void> => {
    if (sessionId) await window.crane.sftp.disconnect(sessionId).catch(() => {});
    sessionId = null;
  };

  try {
    const result = await window.crane.favorites.connect(favorite.id, attemptId);
    sessionId = result.sessionId;
    await dropIfCancelled(attemptId, result.sessionId);

    // The favorite could have been edited while the connection opened.
    if (!bookmark.endpoint || !favoriteMatchesProfile(result.favorite, bookmark.endpoint)) {
      await dropSession();
      pushToast(`“${favorite.name}” changed while connecting. Reassign “${bookmark.label}” before opening it.`);
      return false;
    }
    if (result.favorite.protocol === "s3" && !sameS3StartPrefix(result.favorite.remotePath, favorite.remotePath)) {
      await dropSession();
      pushToast(`“${favorite.name}” changed while connecting. Reassign “${bookmark.label}” before opening it.`);
      return false;
    }

    let listing: DirListing;
    try {
      listing = await window.crane.sftp.list(result.sessionId, bookmark.path);
    } catch (err) {
      await dropIfCancelled(attemptId, result.sessionId);
      await dropSession();
      pushToast(`Couldn’t open ${bookmark.path} on ${favorite.name}: ${(err as Error).message}`);
      return false;
    }
    await dropIfCancelled(attemptId, result.sessionId);

    const previous = getState().panes[paneId].backend;
    if (paneKey(previous) !== previousKey) {
      // The pane moved on while this connection opened; the newer state wins.
      await dropSession();
      return false;
    }
    if (previous.kind === "sftp" && previous.sessionId !== result.sessionId) {
      try {
        await window.crane.sftp.disconnect(previous.sessionId);
      } catch {
        // The bookmark's session is healthy; a stale old session must not block it.
      }
    }
    if (paneId === "left" && previous.kind === "local") rememberLeftLocalPane();
    setBackend(paneId, favoriteBackend(result.favorite, result.sessionId), listing);
    sessionId = null;
    setActive(paneId);
    dismissConnectionToast();
    return true;
  } catch (err) {
    if (!isCurrentConnection(attemptId)) {
      // Cancelled by the user; dropIfCancelled already closed the session.
    } else if (isMissingSecretError(err)) {
      needsSecret = true;
    } else {
      await dropSession();
      pushToast((err as Error).message);
    }
    return false;
  } finally {
    endConnection(attemptId);
    if (needsSecret) {
      openQuickConnect(favorite, paneId);
      pushToast(
        favorite.protocol === "s3"
          ? `Enter S3 credentials to connect, then open “${bookmark.label}” again`
          : `Enter the password to connect, then open “${bookmark.label}” again`,
        "info",
      );
    }
  }
}
