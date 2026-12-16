import * as store from "../services/bookmark-store.service";
import { BookmarkChannels } from "@shared/ipc/ipc.constants";
import { handle } from "./handle";

/** Arguments arrive untyped from the renderer; the store validates every one. */
export function registerBookmarkHandlers(): void {
  handle(BookmarkChannels.list, () => store.listBookmarks());
  handle(BookmarkChannels.add, (input: unknown) => store.addBookmark(input));
  handle(BookmarkChannels.rename, (id: unknown, label: unknown) => store.renameBookmark(id, label));
  handle(BookmarkChannels.remove, (id: unknown) => store.removeBookmark(id));
  handle(BookmarkChannels.reorder, (ids: unknown) => store.reorderBookmarks(ids));
  handle(BookmarkChannels.reassign, (id: unknown, favoriteId: unknown) => store.reassignBookmark(id, favoriteId));
}
