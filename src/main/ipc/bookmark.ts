import * as store from "../services/bookmark-store.service";
import { handle } from "./handle";
import { ipcContract } from "@shared/ipc/ipc-contract";

/** Arguments arrive untyped from the renderer; the store validates every one. */
export function registerBookmarkHandlers(): void {
  handle(ipcContract.bookmarks.list, () => store.listBookmarks());
  handle(ipcContract.bookmarks.add, (input: unknown) => store.addBookmark(input));
  handle(ipcContract.bookmarks.rename, (id: unknown, label: unknown) => store.renameBookmark(id, label));
  handle(ipcContract.bookmarks.remove, (id: unknown) => store.removeBookmark(id));
  handle(ipcContract.bookmarks.reorder, (ids: unknown) => store.reorderBookmarks(ids));
  handle(ipcContract.bookmarks.reassign, (id: unknown, favoriteId: unknown) => store.reassignBookmark(id, favoriteId));
}
