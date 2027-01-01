import type { ConnectionIdentity, ConnectionProtocol, SessionStatus } from "@shared/sftp/sftp.types";
import type { DirListing, Entry, SizeTarget, SortDir, SortKey } from "@shared/fs/fs.types";
import { type PathLib, localPath, remotePath } from "@shared/path/path.utils";
import { pruneSelectionToVisible, visibleEntries } from "../lib/entry.utils";
import { DEFAULT_PREFERENCES } from "@shared/prefs/prefs.constants";
import type { Preferences } from "@shared/prefs/prefs.types";
import { handOffTerminal } from "../lib/terminal-handoff.utils";
import { sameEntries } from "../lib/live-refresh.utils";

/** The left pane starts on the local disk but can host a second server; the right pane is the server (§3.1). */
export type PaneId = "left" | "right";

export type PaneBackend =
  | { kind: "local" }
  /** A remote pane before its session exists; the right pane is hidden until connected. */
  | { kind: "none" }
  | {
      kind: "sftp";
      protocol: ConnectionProtocol;
      sessionId: string;
      host: string;
      username: string;
      /** Originating saved favorite, when this session came from one. */
      favoriteId?: string;
      /** Non-secret identity used to match the live connection to a saved Favorite. */
      identity: ConnectionIdentity;
      /** Local start folder typed for this connection, saved with a new Favorite. */
      startLocalPath?: string;
      status: SessionStatus;
      statusDetail?: string;
      /** S3 identity; absent for SSH/FTP sessions. */
      s3?: { bucket: string; endpoint?: string; region: string; prefix?: string };
      /** SMB share name; absent for other protocols. */
      smbShare?: string;
    };

/** Path semantics for a pane: POSIX on a server, this computer's own for a local pane (§3.1). */
export function pathLib(backend: PaneBackend): PathLib {
  return backend.kind === "sftp" ? remotePath : localPath;
}

/** Narrows a pane's backend to what the folder-size cache keys on. */
export function sizeTarget(backend: PaneBackend): SizeTarget {
  return backend.kind === "sftp" ? { kind: "sftp", sessionId: backend.sessionId } : { kind: "local" };
}

export interface PaneState {
  backend: PaneBackend;
  cwd: string;
  entries: Entry[];
  availBytes: number | null;
  loading: boolean;
  /**
   * Failed listing attempt, kept apart from the last usable cwd/history so
   * breadcrumb, count, and listing survive a bad destination (plans/05).
   */
  error: { path: string; message: string } | null;
  sortKey: SortKey;
  sortDir: SortDir;
  /** Selection tracked by entry name; survives refreshes of the same dir. */
  selected: ReadonlySet<string>;
  /** Keyboard cursor (also the last-clicked row). */
  focused: string | null;
  /** Anchor for shift-range selection. */
  anchor: string | null;
  /** Entry name currently being renamed inline, if any. */
  renaming: string | null;
  history: string[];
  historyIndex: number;
  /** Files view, or the pane's interactive SSH shell. */
  view: "files" | "terminal";
  /** Identity of the pane's shell; survives hiding the terminal. */
  terminalId: string | null;
}

export function initialPane(backend: PaneBackend, sort?: { sortKey: SortKey; sortDir: SortDir }): PaneState {
  return {
    backend,
    cwd: "",
    entries: [],
    availBytes: null,
    loading: false,
    error: null,
    sortKey: sort?.sortKey ?? DEFAULT_PREFERENCES.defaultSortKey,
    sortDir: sort?.sortDir ?? DEFAULT_PREFERENCES.defaultSortDir,
    selected: new Set(),
    focused: null,
    anchor: null,
    renaming: null,
    history: [],
    historyIndex: -1,
    view: "files",
    terminalId: null,
  };
}

/** True while a listing is present and not pending/failed: ops target exactly what's shown. */
export function isUsable(pane: PaneState): boolean {
  return pane.view !== "terminal" && pane.backend.kind !== "none" && pane.cwd !== "" && !pane.loading && pane.error === null;
}

export function prunePaneForVisibility(pane: PaneState, showHidden: boolean, foldersFirst: boolean): PaneState {
  const visible = visibleEntries(pane.entries, pane.sortKey, pane.sortDir, showHidden, foldersFirst);
  return { ...pane, ...pruneSelectionToVisible(pane, visible) };
}

type NavigateMode = "push" | "replace" | "none";

interface NavigateOptions {
  /** Auto refresh: keep loading/error/ops untouched and swallow failures. */
  quiet?: boolean;
}

/** What browsing needs from the store that holds the app snapshot. */
export interface PaneBrowsingHost {
  panes(): Record<PaneId, PaneState>;
  /** Replace the panes, and the active pane when given, as one update. */
  publish(panes: Record<PaneId, PaneState>, active?: PaneId): void;
  /** The only Preferences browsing reads. */
  preferences(): Pick<Preferences, "showHidden" | "foldersFirst" | "defaultSortKey" | "defaultSortDir">;
}

/**
 * Everything the two panes need to browse. The visible half of a pane
 * (PaneState) lives in the host's snapshot; the rest never leaves this module.
 */
export interface PaneBrowsing {
  /**
   * Resolves to true only when the listing committed (cwd/history updated).
   * `toIndex` is the history slot a Back/Forward is moving to; it moves with
   * the commit, so a vanished destination leaves the index armed for a retry.
   */
  navigate(id: PaneId, path: string, mode?: NavigateMode, toIndex?: number, opts?: NavigateOptions): Promise<boolean>;
  refresh(id: PaneId): void;
  goBack(id: PaneId): void;
  goForward(id: PaneId): void;
  goUp(id: PaneId): void;

  /**
   * Swap a pane's backend; the listing, history, and shell belong to the old one.
   * `listing`, already fetched through the new backend, becomes the first
   * listing, so a caller can check a destination before replacing the pane.
   */
  setBackend(id: PaneId, backend: PaneBackend, listing?: DirListing): void;
  /**
   * Move a pane into the other slot, replacing what was there, and make it
   * active. Its folder, history, selection, sort, view and shell survive, a
   * listing in flight resumes in the new slot, and the old slot is left empty.
   */
  movePane(from: PaneId, to: PaneId): void;
  /** Point the panes showing this live session at the Favorite just created for it. */
  linkPaneFavorite(sessionId: string, favoriteId: string): void;
  updateSessionStatus(sessionId: string, status: SessionStatus, detail?: string): void;
  /** Which view the pane shows, and the shell it owns (set by terminal.store). */
  setPaneTerminal(id: PaneId, patch: Partial<Pick<PaneState, "view" | "terminalId">>): void;

  /**
   * Ask a pane to quietly re-list its visible folder. Calls coalesce into one
   * trailing refresh; `minIntervalMs` caps the rate for busy folder copies.
   */
  requestAutoRefresh(id: PaneId, opts?: { minIntervalMs?: number }): void;
  /** Bind local-folder notifications, window focus and tab visibility once. */
  initLiveRefresh(): void;
  /** Point main's watchers at the folders shown. The host calls this after every update. */
  syncWatches(): void;

  setSort(id: PaneId, key: SortKey): void;
  setRenaming(id: PaneId, name: string | null): void;
  /** Select the given names (used after ops to highlight results). */
  selectNames(id: PaneId, names: string[]): void;
  selectOnly(id: PaneId, name: string): void;
  toggleSelect(id: PaneId, name: string): void;
  /** Range-select from the anchor to `name` over the given visible order. */
  extendTo(id: PaneId, name: string, visible: readonly Entry[]): void;
  selectAll(id: PaneId, visible: readonly Entry[]): void;
  clearSelection(id: PaneId): void;
  moveFocus(id: PaneId, delta: number, extend: boolean, visible: readonly Entry[]): void;
}

const PANE_IDS = ["left", "right"] as const;

const AUTO_REFRESH_DEBOUNCE_MS = 250;
const AUTO_REFRESH_MAX_WAIT_MS = 1000;
const FOCUS_REFRESH_MIN_AGE_MS = 5000;

interface AutoRefreshState {
  timer: NodeJS.Timeout | null;
  firstRequestAt: number | null;
  lastFiredAt: number;
  minIntervalMs: number;
  dirty: boolean;
  /** A quiet listing is running; requests collapse into one follow-up. */
  inFlight: boolean;
}

/**
 * The private state of whatever a slot is browsing. A backend swap or a move
 * replaces the whole record, so a new field is reset without further code, and
 * async work that still holds the old record can tell it no longer counts.
 */
interface BrowsingRecord {
  /** Bumped by every listing; only the latest one may commit. */
  generation: number;
  /**
   * Latest non-quiet navigation, current while its `generation` is. A move
   * resumes this target instead of re-listing the old folder, because the
   * listing it was waiting for no longer belongs to either slot.
   */
  pendingNav: { path: string; mode: NavigateMode; toIndex?: number; generation: number } | null;
  /** Replaced by a user navigation, so a stale quiet listing cannot clear a newer run. */
  auto: AutoRefreshState;
  lastListedAt: number;
}

/**
 * What main watches for a slot. Main keys watchers by slot, so this stays put
 * when the browsing record is replaced.
 */
interface SlotWatch {
  path: string | null;
  /** A failed arm target; retried only when a later listing completes (or the target changes). */
  unarmedPath: string | null | undefined;
}

function idleAutoRefresh(): AutoRefreshState {
  return { timer: null, firstRequestAt: null, lastFiredAt: 0, minIntervalMs: 0, dirty: false, inFlight: false };
}

function newRecord(lastListedAt: number): BrowsingRecord {
  return { generation: 0, pendingNav: null, auto: idleAutoRefresh(), lastListedAt };
}

export function createPaneBrowsing(host: PaneBrowsingHost): PaneBrowsing {
  const records: Record<PaneId, BrowsingRecord> = { left: newRecord(0), right: newRecord(0) };
  const watches: Record<PaneId, SlotWatch> = {
    left: { path: null, unarmedPath: undefined },
    right: { path: null, unarmedPath: undefined },
  };
  // The preload bridge the live-refresh listeners were bound to. The app has one
  // bridge, so this binds once; a test that installs a new fake window gets its
  // own binding.
  let liveRefreshBridge: Window["crane"] | null = null;

  function pane(id: PaneId): PaneState {
    return host.panes()[id];
  }

  function setPane(id: PaneId, patch: Partial<PaneState>): void {
    const panes = host.panes();
    host.publish({ ...panes, [id]: { ...panes[id], ...patch } });
  }

  /** Give a slot a fresh record; listings and refreshes of the old one are dead. */
  function replaceRecord(id: PaneId, lastListedAt: number): void {
    resetAutoRefresh(id);
    records[id] = newRecord(lastListedAt);
  }

  async function navigate(
    id: PaneId,
    path: string,
    mode: NavigateMode = "push",
    toIndex?: number,
    opts: NavigateOptions = {},
  ): Promise<boolean> {
    const start = pane(id);
    if (start.backend.kind === "none") return false;
    const record = records[id];
    const generation = ++record.generation;
    const isCurrent = (): boolean => records[id] === record && record.generation === generation;
    const settlePending = (): void => {
      if (record.pendingNav?.generation === generation) record.pendingNav = null;
    };
    if (!opts.quiet) record.pendingNav = { path, mode, ...(toIndex !== undefined ? { toIndex } : {}), generation };
    if (!opts.quiet) resetAutoRefresh(id);
    const samePath = start.cwd === path;
    if (!opts.quiet) setPane(id, { loading: true, ...(samePath ? {} : { error: null }) });
    try {
      const backend = start.backend;
      const listing =
        backend.kind === "sftp" ? await window.crane.sftp.list(backend.sessionId, path) : await window.crane.fs.list(path);
      if (!isCurrent()) return false;
      const prev = pane(id);
      if (opts.quiet && samePath && prev.availBytes === listing.availBytes && sameEntries(prev.entries, listing.entries)) {
        record.lastListedAt = Date.now();
        // A successful re-list also retries a watcher that main could not arm.
        watches[id].unarmedPath = undefined;
        syncWatch(id);
        settlePending();
        return true;
      }
      let history = prev.history;
      let historyIndex = prev.historyIndex;
      if (mode === "push" && prev.cwd !== path) {
        history = [...history.slice(0, historyIndex + 1), path];
        historyIndex = history.length - 1;
      } else if (mode === "replace" || history.length === 0) {
        history = [...history.slice(0, historyIndex), path];
        historyIndex = history.length - 1;
      }
      const { showHidden, foldersFirst } = host.preferences();
      const pruned = samePath
        ? pruneSelectionToVisible(prev, visibleEntries(listing.entries, prev.sortKey, prev.sortDir, showHidden, foldersFirst))
        : null;
      // A completed listing may retry an arm that failed earlier.
      watches[id].unarmedPath = undefined;
      setPane(id, {
        cwd: listing.path,
        entries: listing.entries,
        availBytes: listing.availBytes,
        ...(opts.quiet ? {} : { loading: false, error: null }),
        history,
        historyIndex: toIndex ?? historyIndex,
        ...(pruned ?? { selected: new Set<string>(), focused: null, anchor: null, renaming: null }),
      });
      record.lastListedAt = Date.now();
      settlePending();
      return true;
    } catch (err) {
      if (!isCurrent()) return false;
      settlePending();
      if (opts.quiet) return false;
      setPane(id, { loading: false, error: { path, message: (err as Error).message } });
      return false;
    }
  }

  function invalidateFolderSize(target: PaneState): void {
    void window.crane.folderSize.invalidate(sizeTarget(target.backend), target.cwd).catch(() => {});
  }

  function refresh(id: PaneId): void {
    const current = pane(id);
    if (!current.cwd) return;
    invalidateFolderSize(current);
    void navigate(id, current.cwd, "none");
  }

  function goBack(id: PaneId): void {
    const { history, historyIndex } = pane(id);
    if (historyIndex <= 0) return;
    void navigate(id, history[historyIndex - 1], "none", historyIndex - 1);
  }

  function goForward(id: PaneId): void {
    const { history, historyIndex } = pane(id);
    if (historyIndex >= history.length - 1) return;
    void navigate(id, history[historyIndex + 1], "none", historyIndex + 1);
  }

  function goUp(id: PaneId): void {
    const { backend, cwd } = pane(id);
    const lib = pathLib(backend);
    if (!cwd || lib.isRoot(cwd)) return;
    const parent = lib.dirname(cwd);
    const from = lib.basename(cwd);
    void navigate(id, parent).then(() => {
      const p = pane(id);
      if (p.cwd === parent && p.entries.some((e) => e.name === from)) selectOnly(id, from);
    });
  }

  function setBackend(id: PaneId, backend: PaneBackend, listing?: DirListing): void {
    replaceRecord(id, listing ? Date.now() : records[id].lastListedAt);
    const { sortKey, sortDir } = pane(id);
    setPane(id, {
      ...initialPane(backend, { sortKey, sortDir }),
      ...(listing
        ? {
            cwd: listing.path,
            entries: listing.entries,
            availBytes: listing.availBytes,
            history: [listing.path],
            historyIndex: 0,
          }
        : {}),
    });
  }

  function movePane(from: PaneId, to: PaneId): void {
    const moved = pane(from);
    const { generation, pendingNav, lastListedAt } = records[from];
    const pending = pendingNav?.generation === generation ? pendingNav : null;
    const { defaultSortKey, defaultSortDir } = host.preferences();
    // The old view unmounts while its terminal id moves to the other slot.
    if (moved.terminalId) handOffTerminal(moved.terminalId);
    // Work in flight is bound to the slot it started in, so both slots get a
    // new record and the listing is started again rather than carried over.
    replaceRecord(from, lastListedAt);
    replaceRecord(to, lastListedAt);
    host.publish(
      {
        ...host.panes(),
        [to]: { ...moved, renaming: null, loading: false },
        [from]: initialPane({ kind: "none" }, { sortKey: defaultSortKey, sortDir: defaultSortDir }),
      },
      to,
    );
    // Resume the listing the closed slot was waiting for (a first listing has no
    // cwd yet, so a plain refresh would leave the pane blank).
    if (pending) void navigate(to, pending.path, pending.mode, pending.toIndex);
    else if (moved.loading) refresh(to);
  }

  function linkPaneFavorite(sessionId: string, favoriteId: string): void {
    for (const id of PANE_IDS) {
      const backend = pane(id).backend;
      if (backend.kind === "sftp" && backend.sessionId === sessionId) {
        setPane(id, { backend: { ...backend, favoriteId } });
      }
    }
  }

  function updateSessionStatus(sessionId: string, status: SessionStatus, detail?: string): void {
    for (const id of PANE_IDS) {
      const backend = pane(id).backend;
      if (backend.kind === "sftp" && backend.sessionId === sessionId) {
        setPane(id, { backend: { ...backend, status, statusDetail: detail } });
        if (status === "connected") refresh(id);
        if (status === "disconnected") setPane(id, { view: "files", terminalId: null });
      }
    }
  }

  function setPaneTerminal(id: PaneId, patch: Partial<Pick<PaneState, "view" | "terminalId">>): void {
    setPane(id, patch);
    if (patch.view === "files" && records[id].auto.dirty) requestAutoRefresh(id);
  }

  /**
   * Drop any pending or running quiet refresh for a pane. Used when the pane's
   * identity changes, or a user navigation supersedes it: a listing that never
   * settles must not leave the pane unable to refresh again.
   */
  function resetAutoRefresh(id: PaneId): void {
    const { timer } = records[id].auto;
    if (timer) clearTimeout(timer);
    records[id].auto = idleAutoRefresh();
  }

  function requestAutoRefresh(id: PaneId, opts: { minIntervalMs?: number } = {}): void {
    const { auto } = records[id];
    if (opts.minIntervalMs !== undefined) auto.minIntervalMs = Math.max(auto.minIntervalMs, opts.minIntervalMs);
    if (auto.inFlight) {
      auto.dirty = true;
      return;
    }
    auto.firstRequestAt ??= Date.now();
    scheduleAutoRefresh(id, AUTO_REFRESH_DEBOUNCE_MS);
  }

  function scheduleAutoRefresh(id: PaneId, delayMs: number): void {
    const { auto } = records[id];
    if (auto.timer) clearTimeout(auto.timer);
    const now = Date.now();
    const minDue = auto.lastFiredAt + auto.minIntervalMs;
    const deadline = (auto.firstRequestAt ?? now) + Math.max(AUTO_REFRESH_MAX_WAIT_MS, auto.minIntervalMs);
    const when = Math.max(now, minDue, Math.min(now + delayMs, deadline));
    auto.timer = setTimeout(() => {
      auto.timer = null;
      void fireAutoRefresh(id);
    }, when - now);
  }

  async function fireAutoRefresh(id: PaneId): Promise<void> {
    const record = records[id];
    const { auto } = record;
    if (auto.inFlight) {
      auto.dirty = true;
      return;
    }
    const current = pane(id);
    const hidden = typeof document !== "undefined" && document.hidden;
    if (current.view === "terminal" || current.backend.kind === "none" || !current.cwd || hidden) {
      auto.dirty = true;
      auto.firstRequestAt = null;
      auto.minIntervalMs = 0;
      return;
    }
    if (current.loading || current.renaming !== null) {
      auto.dirty = true;
      // A busy pane retries at a real 250 ms cadence. Resetting the window keeps
      // that delay separate from the burst deadline, which would otherwise be in
      // the past and turn every retry into an immediate one.
      auto.firstRequestAt = Date.now();
      scheduleAutoRefresh(id, AUTO_REFRESH_DEBOUNCE_MS);
      return;
    }
    auto.dirty = false;
    auto.firstRequestAt = null;
    auto.lastFiredAt = Date.now();
    auto.minIntervalMs = 0;
    record.lastListedAt = Date.now();
    auto.inFlight = true;
    try {
      invalidateFolderSize(current);
      await navigate(id, current.cwd, "none", undefined, { quiet: true });
    } finally {
      // A reset (backend swap or user navigation) already handed this pane to a
      // newer run; a late settle must not clear that run's in-flight flag.
      if (records[id].auto === auto) {
        auto.inFlight = false;
        if (auto.dirty) {
          auto.dirty = false;
          auto.firstRequestAt = Date.now();
          scheduleAutoRefresh(id, AUTO_REFRESH_DEBOUNCE_MS);
        }
      }
    }
  }

  function initLiveRefresh(): void {
    if (liveRefreshBridge === window.crane) return;
    liveRefreshBridge = window.crane;
    window.crane.fs.onChanged(({ path, closed }) => {
      for (const id of PANE_IDS) {
        const { backend, cwd } = pane(id);
        if (backend.kind !== "local" || cwd !== path) continue;
        // Main lost or closed the watcher: forget it so the next listing arms a
        // fresh one instead of trusting a watch that no longer exists.
        if (closed && watches[id].path === path) watches[id].path = null;
        requestAutoRefresh(id);
      }
    });
    window.addEventListener("focus", () => {
      for (const id of PANE_IDS) {
        if (pane(id).backend.kind !== "sftp") continue;
        if (Date.now() - records[id].lastListedAt < FOCUS_REFRESH_MIN_AGE_MS) continue;
        requestAutoRefresh(id);
      }
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) return;
        for (const id of PANE_IDS) {
          if (records[id].auto.dirty) requestAutoRefresh(id);
        }
      });
    }
  }

  function syncWatches(): void {
    for (const id of PANE_IDS) syncWatch(id);
  }

  /** Point main's watcher at exactly the folder a local pane shows. */
  function syncWatch(id: PaneId): void {
    if (typeof window === "undefined" || !window.crane?.fs?.watch) return;
    const { backend, cwd } = pane(id);
    const watch = watches[id];
    const desired = backend.kind === "local" && cwd ? cwd : null;
    if (desired === watch.path) return;
    // A failed arm is retried by a later listing, not by unrelated state changes.
    if (desired === watch.unarmedPath) return;
    watch.path = desired;
    watch.unarmedPath = undefined;
    try {
      void window.crane.fs
        .watch(id, desired)
        .then((armed) => {
          // Main could not arm the watcher (typically the folder vanished before
          // setup). Forget the path so the next listing tries again.
          if (armed === false && watch.path === desired) {
            watch.path = null;
            watch.unarmedPath = desired;
          }
        })
        .catch(() => {});
    } catch {
      // A test harness or an old preload without the watch bridge: stay quiet.
    }
  }

  function setSort(id: PaneId, key: SortKey): void {
    const { sortKey, sortDir } = pane(id);
    if (sortKey === key) {
      setPane(id, { sortDir: sortDir === "asc" ? "desc" : "asc" });
    } else {
      setPane(id, { sortKey: key, sortDir: key === "mtime" ? "desc" : "asc" });
    }
  }

  function setRenaming(id: PaneId, name: string | null): void {
    setPane(id, { renaming: name });
  }

  function selectNames(id: PaneId, names: string[]): void {
    setPane(id, {
      selected: new Set(names),
      focused: names[0] ?? null,
      anchor: names[0] ?? null,
    });
  }

  function selectOnly(id: PaneId, name: string): void {
    setPane(id, { selected: new Set([name]), focused: name, anchor: name });
  }

  function toggleSelect(id: PaneId, name: string): void {
    const next = new Set(pane(id).selected);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setPane(id, { selected: next, focused: name, anchor: name });
  }

  function extendTo(id: PaneId, name: string, visible: readonly Entry[]): void {
    const current = pane(id);
    const anchor = current.anchor ?? current.focused ?? name;
    const ai = visible.findIndex((e) => e.name === anchor);
    const bi = visible.findIndex((e) => e.name === name);
    if (ai === -1 || bi === -1) {
      selectOnly(id, name);
      return;
    }
    const [lo, hi] = ai < bi ? [ai, bi] : [bi, ai];
    const next = new Set(visible.slice(lo, hi + 1).map((e) => e.name));
    setPane(id, { selected: next, focused: name, anchor });
  }

  function selectAll(id: PaneId, visible: readonly Entry[]): void {
    setPane(id, { selected: new Set(visible.map((e) => e.name)) });
  }

  function clearSelection(id: PaneId): void {
    setPane(id, { selected: new Set(), focused: null, anchor: null });
  }

  function moveFocus(id: PaneId, delta: number, extend: boolean, visible: readonly Entry[]): void {
    if (visible.length === 0) return;
    const { focused } = pane(id);
    const cur = visible.findIndex((e) => e.name === focused);
    let next: number;
    if (cur === -1) {
      next = delta > 0 ? 0 : visible.length - 1;
    } else {
      next = Math.min(visible.length - 1, Math.max(0, cur + delta));
    }
    const name = visible[next].name;
    if (extend) {
      extendTo(id, name, visible);
    } else {
      selectOnly(id, name);
    }
  }

  return {
    navigate,
    refresh,
    goBack,
    goForward,
    goUp,
    setBackend,
    movePane,
    linkPaneFavorite,
    updateSessionStatus,
    setPaneTerminal,
    requestAutoRefresh,
    initLiveRefresh,
    syncWatches,
    setSort,
    setRenaming,
    selectNames,
    selectOnly,
    toggleSelect,
    extendTo,
    selectAll,
    clearSelection,
    moveFocus,
  };
}
