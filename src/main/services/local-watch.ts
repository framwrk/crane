/**
 * One non-recursive folder watcher per pane, so a local listing can refresh
 * itself after another app changes the folder. Events are debounced and also
 * bounded by a max wait, so a continuous burst still produces about one
 * refresh per second instead of one per write.
 */
import { type FSWatcher, existsSync, watch } from "node:fs";

export type WatchOwner = "left" | "right";

/** `closed` marks a watcher main lost, so the renderer can arm a new one. */
export type WatchNotify = (path: string, closed?: boolean) => void;

const WATCH_DEBOUNCE_MS = 300;
const WATCH_MAX_WAIT_MS = 1000;

interface WatchEntry {
  path: string;
  notify: WatchNotify;
  watcher: FSWatcher;
  timer: NodeJS.Timeout | null;
  firstEventAt: number | null;
  closed: boolean;
}

const watchers = new Map<WatchOwner, WatchEntry>();

function close(owner: WatchOwner, entry: WatchEntry): void {
  if (entry.closed) return;
  entry.closed = true;
  if (entry.timer) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  entry.watcher.close();
  if (watchers.get(owner) === entry) watchers.delete(owner);
  entry.notify(entry.path, true);
}

/** Replace the owner's watcher; null stops it. Path must be absolute.
 *  Returns false when the folder could not be watched. A failed setup stays
 *  silent: reporting it as a change would make the renderer re-list, retry the
 *  watch and fail again, forever. The renderer retries on its next listing. */
export function watchDir(owner: WatchOwner, path: string | null, notify: WatchNotify): boolean {
  const existing = watchers.get(owner);
  if (existing && existing.path === path) return true;
  if (existing) {
    existing.closed = true;
    if (existing.timer) clearTimeout(existing.timer);
    existing.watcher.close();
    watchers.delete(owner);
  }
  if (path === null) return true;

  const entry: WatchEntry = {
    path,
    notify,
    watcher: undefined as unknown as FSWatcher,
    timer: null,
    firstEventAt: null,
    closed: false,
  };

  const schedule = (): void => {
    const now = Date.now();
    entry.firstEventAt ??= now;
    if (entry.timer) clearTimeout(entry.timer);
    const wait = Math.max(0, Math.min(WATCH_DEBOUNCE_MS, entry.firstEventAt + WATCH_MAX_WAIT_MS - now));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.firstEventAt = null;
      if (entry.closed) return;
      // The folder vanished: close and let the renderer's quiet refresh fail
      // silently, exactly like a renamed directory.
      if (!existsSync(entry.path)) {
        close(owner, entry);
        return;
      }
      entry.notify(entry.path);
    }, wait);
  };

  try {
    entry.watcher = watch(path, (_event, filename) => {
      if (filename === ".DS_Store") return;
      schedule();
    });
  } catch {
    return false;
  }
  entry.watcher.on("error", () => close(owner, entry));
  watchers.set(owner, entry);
  return true;
}

export function stopAllWatchers(): void {
  for (const [owner, entry] of watchers) {
    entry.closed = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher.close();
    watchers.delete(owner);
  }
}
