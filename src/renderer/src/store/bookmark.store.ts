import {
  type AppState,
  type BookmarkDialogRequest,
  type PaneBackend,
  type PaneId,
  beginConnection,
  connectionTargetPane,
  dismissConnectionToast,
  endConnection,
  getState,
  ipcErrorMessage,
  isCurrentConnection,
  loadBookmarks,
  navigate,
  openQuickConnect,
  pushToast,
  setActive,
  setBackend,
  setBookmarkDialog,
  setBookmarks,
} from "./pane.store";
import { addPaneToFavorites, favoriteBackend, favoriteHostLabel } from "./favorite.store";
import { defaultBookmarkLabel, moveBookmarkIds } from "../lib/bookmark.utils";
import { dropIfCancelled, rememberLeftLocalPane } from "./sftp.store";
import { favoriteMatchesProfile, isMissingSecretError } from "@shared/favorite/favorite.utils";
import { sidebarClickTarget, sidebarHighlightPane } from "../lib/local-pane.utils";
import type { Bookmark } from "@shared/bookmark/bookmark.types";
import type { DirListing } from "@shared/fs/fs.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import { isModalOpen } from "./modal.store";
import { localPath } from "@shared/path/path.utils";
import { openSidebarLocation } from "./local-pane.store";
import { paneHostLabel } from "../lib/pane-host.utils";
import { platform } from "@shared/platform/platform.utils";
import { rootNameFor } from "../lib/volume.utils";
import { sameS3StartPrefix } from "@shared/bookmark/bookmark.utils";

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
    pushToast(`Disconnect a server to open “${bookmark.label}” on ${platform.computer}`, "info");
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

// ── Bookmark interface ──────────────────────────────────────────────────────

/**
 * The saved favorite a live remote pane's folder can be bookmarked through:
 * the favorite it was opened from while that still matches, otherwise the
 * first favorite that serves the same connection. Null for a connection that
 * is not saved, which the dialog offers to add to Favorites first.
 */
export function paneBookmarkFavorite(backend: PaneBackend, favorites: readonly Favorite[]): Favorite | null {
  if (backend.kind !== "sftp" || backend.status !== "connected") return null;
  const own = backend.favoriteId ? favorites.find((f) => f.id === backend.favoriteId) : undefined;
  if (own && paneServesFavorite(backend, own)) return own;
  const unlinked: PaneBackend = { ...backend, favoriteId: undefined };
  return favorites.find((f) => paneServesFavorite(unlinked, f)) ?? null;
}

/** The dialog request for bookmarking a pane's folder, or why it cannot be bookmarked. */
export function bookmarkRequestForPane(
  paneId: PaneId,
  state: AppState = getState(),
): { request: BookmarkDialogRequest } | { reason: string } {
  const pane = state.panes[paneId];
  const backend = pane.backend;
  if (backend.kind === "none") return { reason: "Connect to a server first" };
  if (!pane.cwd) return { reason: "This pane has no folder to bookmark yet" };
  if (backend.kind === "local") {
    return {
      request: {
        mode: "create",
        paneId,
        location: "local",
        path: pane.cwd,
        defaultLabel: localPath.isRoot(pane.cwd) ? rootNameFor(pane.cwd, state.volumes) : localPath.basename(pane.cwd),
      },
    };
  }
  if (backend.status !== "connected") return { reason: "Reconnect to bookmark this folder" };
  const favorite = paneBookmarkFavorite(backend, state.favorites);
  const host = paneHostLabel(backend.host, { bucket: backend.s3?.bucket, share: backend.smbShare });
  return {
    request: {
      mode: "create",
      paneId,
      location: "remote",
      path: pane.cwd,
      sessionId: backend.sessionId,
      ...(favorite ? { favoriteId: favorite.id } : {}),
      defaultLabel: defaultBookmarkLabel(pane.cwd, favorite?.name ?? host),
    },
  };
}

/** "Bookmark This Folder…" for a pane: open the dialog, or explain why not. */
export function requestBookmarkPane(paneId: PaneId): void {
  if (isModalOpen()) return;
  const result = bookmarkRequestForPane(paneId);
  if ("reason" in result) {
    pushToast(result.reason, "info");
    return;
  }
  setBookmarkDialog(result.request);
}

/** Open the edit dialog for a bookmark. */
export function requestEditBookmark(bookmark: Bookmark): void {
  if (isModalOpen()) return;
  setBookmarkDialog({ mode: "edit", bookmarkId: bookmark.id });
}

/**
 * Save the create dialog. An unsaved remote connection is first added to
 * Favorites through the same flow as the pane's star; the bookmark is added
 * only once that succeeds. Resolves to an error message for the dialog, or
 * null when the bookmark exists.
 */
export async function saveNewBookmark(
  request: Extract<BookmarkDialogRequest, { mode: "create" }>,
  label: string,
): Promise<string | null> {
  let favoriteId = request.favoriteId;
  if (request.location === "remote") {
    const backend = getState().panes[request.paneId].backend;
    if (backend.kind !== "sftp" || backend.sessionId !== request.sessionId || backend.status !== "connected") {
      return "The connection this folder came from has closed. Reconnect and try again.";
    }
    if (!favoriteId) {
      if (!(await addPaneToFavorites(request.paneId))) return "Couldn’t add this connection to Favorites.";
      const saved = paneBookmarkFavorite(getState().panes[request.paneId].backend, getState().favorites);
      if (!saved) return "The saved favorite starts somewhere else on this server. Open it from Favorites and bookmark again.";
      favoriteId = saved.id;
    } else if (!getState().favorites.some((f) => f.id === favoriteId)) {
      return "This connection’s favorite was deleted. Close and bookmark the folder again.";
    }
  }
  try {
    const { bookmark, created } = await window.crane.bookmarks.add({
      label,
      location: request.location,
      path: request.path,
      ...(request.location === "remote" ? { favoriteId } : {}),
    });
    await loadBookmarks();
    pushToast(created ? `Bookmarked “${bookmark.label}”` : `Already bookmarked as “${bookmark.label}”`, "info");
    return null;
  } catch (err) {
    return ipcErrorMessage(err, "Couldn’t add the bookmark");
  }
}

/**
 * Save the edit dialog: reassign a remote bookmark when its favorite changed
 * or it could not open, then rename it. Resolves to an error message or null.
 */
export async function saveBookmarkEdit(bookmark: Bookmark, label: string, favoriteId?: string): Promise<string | null> {
  try {
    const reassign =
      bookmark.location === "remote" &&
      favoriteId !== undefined &&
      (favoriteId !== bookmark.favoriteId || bookmark.status !== "available");
    if (reassign) await window.crane.bookmarks.reassign(bookmark.id, favoriteId);
    if (label !== bookmark.label) await window.crane.bookmarks.rename(bookmark.id, label);
    return null;
  } catch (err) {
    return ipcErrorMessage(err, "Couldn’t save the bookmark");
  } finally {
    await loadBookmarks();
  }
}

/** Remove only the bookmark; its folder and favorite are untouched. */
export async function removeBookmark(bookmark: Bookmark): Promise<void> {
  try {
    await window.crane.bookmarks.remove(bookmark.id);
    pushToast(`Removed bookmark “${bookmark.label}”`, "info");
  } catch (err) {
    pushToast(`Couldn’t remove “${bookmark.label}”: ${ipcErrorMessage(err)}`);
  }
  await loadBookmarks();
}

/** Save a new order. The sidebar shows it at once; main's order wins after. */
export async function reorderBookmarks(ids: string[]): Promise<void> {
  const byId = new Map(getState().bookmarks.map((b) => [b.id, b]));
  const next = ids.map((id) => byId.get(id)).filter((b): b is Bookmark => b !== undefined);
  if (next.length === byId.size) setBookmarks(next);
  try {
    await window.crane.bookmarks.reorder(ids);
  } catch (err) {
    pushToast(`Couldn’t reorder bookmarks: ${ipcErrorMessage(err)}`);
  }
  await loadBookmarks();
}

/** Move a bookmark one place up or down; false when it is already at that end. */
export async function moveBookmark(id: string, delta: -1 | 1): Promise<boolean> {
  const ids = moveBookmarkIds(
    getState().bookmarks.map((b) => b.id),
    id,
    delta,
  );
  if (!ids) return false;
  await reorderBookmarks(ids);
  return true;
}

const SIDE: Record<PaneId, string> = { left: "left", right: "right" };

/**
 * Where opening a bookmark lands, for its tooltip: the pane it reuses, or the
 * pane a new connection takes and the server that pane would drop.
 */
export function bookmarkOpenHint(bookmark: Bookmark, state: AppState = getState()): string | null {
  if (bookmark.location === "local") {
    return canOpenLocalBookmark(state) ? null : `Disconnect a server to open folders on ${platform.computer}`;
  }
  if (bookmark.status !== "available") return null;
  const reuse = bookmarkReusePane(bookmark, state);
  if (reuse) return `Opens in the ${SIDE[reuse]} pane`;
  const right = state.panes.right.backend;
  const target: PaneId = right.kind === "sftp" && right.status === "connected" ? state.active : "right";
  const replaced = state.panes[target].backend;
  if (replaced.kind === "sftp") {
    const host = paneHostLabel(replaced.host, { bucket: replaced.s3?.bucket, share: replaced.smbShare });
    return `Connects in the ${SIDE[target]} pane, replacing ${host}`;
  }
  return `Connects in the ${SIDE[target]} pane`;
}

/** Whether a pane shows this bookmark's folder right now. */
export function isBookmarkCurrent(bookmark: Bookmark, state: AppState = getState()): boolean {
  if (bookmark.location === "local") {
    const pane = sidebarHighlightPane({ panes: state.panes, active: state.active, connecting: state.connecting !== null });
    return pane !== null && state.panes[pane].cwd === bookmark.path;
  }
  const reuse = bookmarkReusePane(bookmark, state);
  return reuse !== null && state.panes[reuse].cwd === bookmark.path;
}

export type BookmarkMenuAction = "open" | "edit" | "up" | "down" | "remove";

/** The native context menu for a bookmark row. */
export async function bookmarkContextMenu(bookmark: Bookmark): Promise<BookmarkMenuAction | null> {
  const ids = getState().bookmarks.map((b) => b.id);
  const index = ids.indexOf(bookmark.id);
  const problem = bookmark.status !== "available";
  let choice: string | null;
  try {
    choice = await window.crane.ui.contextMenu([
      { id: "open", label: "Open", enabled: !problem },
      { type: "separator" },
      { id: "edit", label: problem ? "Reassign…" : "Edit Bookmark…" },
      { id: "up", label: "Move Up", enabled: index > 0 },
      { id: "down", label: "Move Down", enabled: index >= 0 && index < ids.length - 1 },
      { type: "separator" },
      { id: "remove", label: "Remove Bookmark" },
    ]);
  } catch (err) {
    pushToast(`Couldn't open menu: ${ipcErrorMessage(err)}`);
    return null;
  }
  return choice === "open" || choice === "edit" || choice === "up" || choice === "down" || choice === "remove" ? choice : null;
}
