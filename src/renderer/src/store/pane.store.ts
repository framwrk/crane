import type { ConnectionIdentity, ConnectionProtocol, HostKeyPrompt, SessionStatus } from "@shared/sftp/sftp.types";
import type { DirListing, Entry, KnownFolders, SizeTarget, SortDir, SortKey, VolumeInfo } from "@shared/fs/fs.types";
import type { Preferences, RowDensity, SpeedUnit, TransferPanelSide } from "@shared/prefs/prefs.types";
import { focusPaneFiles, focusPaneTerminal } from "../lib/pane-focus.utils";
import { localPath, remotePath } from "@shared/path/path.utils";
import { pruneSelectionToVisible, visibleEntries } from "../lib/entry.utils";
import type { Bookmark } from "@shared/bookmark/bookmark.types";
import type { ClosePromptRequest } from "@shared/ipc/ipc-api.types";
import { DEFAULT_PREFERENCES } from "@shared/prefs/prefs.constants";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import type { RecoveredEditsNotice } from "@shared/edit/edit.types";
import type { WhatsNewPending } from "@shared/changelog/changelog.types";
import { closeLocalPaneTarget } from "../lib/local-pane.utils";
import { handOffTerminal } from "../lib/terminal-handoff.utils";
import { sameEntries } from "../lib/live-refresh.utils";
import { useSyncExternalStore } from "react";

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

/** Path semantics for a pane: POSIX either way, but kept distinct (§3.1). */
export function pathLib(backend: PaneBackend): typeof localPath {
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

export interface Toast {
  id: number;
  message: string;
  kind: "error" | "info" | "success";
  /** The exit animation is playing; the row is inert until removal. */
  exiting?: boolean;
}

/** A remote connection that is opening but has no session yet. */
export interface ConnectionAttempt {
  /** Identifies the attempt to main, so it can be cancelled while it opens. */
  id: string;
  paneId: PaneId;
  /** Server identity shown while the connection opens. */
  label: string;
  /** Host shown in the pane chip, built with paneHostLabel to match the connected pane's chip. */
  host: string;
  /** Shown in the pane chip's badge so the host keeps its place once connected. */
  protocol: ConnectionProtocol;
  /** Set when the attempt came from a favorite, so its row can show progress. */
  favoriteId?: string;
}

/**
 * The bookmark dialog. `create` bookmarks a pane's folder; a remote pane with
 * no saved favorite has no `favoriteId`, so saving adds it to Favorites first.
 * `edit` renames a bookmark and, for a remote one, can reassign its favorite.
 */
/** Settings tabs other surfaces may open directly. */
export type SettingsTabRequest = "whats-new" | "agents";

export type BookmarkDialogRequest =
  | {
      mode: "create";
      paneId: PaneId;
      location: "local" | "remote";
      path: string;
      /** Remote only: the live session the folder was read from. */
      sessionId?: string;
      /** Remote only: the favorite the bookmark connects through, when the pane has one. */
      favoriteId?: string;
      defaultLabel: string;
    }
  | { mode: "edit"; bookmarkId: string };

/** One pane's folder as the Compare Folders dialog shows it. */
export interface ComparisonDialogSide {
  paneId: PaneId;
  path: string;
  ref: EndpointRef;
  /** "This Mac", the pane's favorite name, or its host. */
  name: string;
  /** Endpoint text for a remote pane, e.g. "SFTP alice@example.com:22". */
  detail?: string;
}

/**
 * The Compare Folders dialog. Both folders are captured when it opens, so the
 * panes can keep browsing without changing what is being compared.
 */
export interface ComparisonDialogRequest {
  left: ComparisonDialogSide;
  right: ComparisonDialogSide;
  /** The pane it was opened from is the initial source. */
  initialSource: PaneId;
}

/** A pending "replace this server with a Local pane" confirmation. */
export interface ReplacePanePrompt {
  paneId: PaneId;
  /** The session the user agreed to drop; re-checked before disconnecting. */
  sessionId: string;
  /** Pane-header name shown in the title. */
  server: string;
  /** Folder to open after replacing, when the request named one. */
  path?: string;
  /** Sidebar row label for the description copy. */
  locationName?: string;
  source: "new" | "sidebar";
}

export interface AppState {
  active: PaneId;
  panes: Record<PaneId, PaneState>;
  showHidden: boolean;
  /** Preference seeding the connect dialog's concurrency field. */
  defaultConcurrency: number;
  /** Preference: total folder contents instead of showing "--" for size. */
  calculateFolderSizes: boolean;
  /** Preference: extend the above to remote panes. */
  calculateRemoteFolderSizes: boolean;
  /** Preference: sort applied to new listings and when the default changes. */
  defaultSortKey: SortKey;
  defaultSortDir: SortDir;
  /** Preference: keep folders above files regardless of the sort key. */
  foldersFirst: boolean;
  /** Preference: file-list row spacing. */
  rowDensity: RowDensity;
  /** Preference: largest file the inspector previews inline. */
  previewMaxBytes: number;
  /** Preference: unit used to display transfer speeds and the speed limit. */
  speedUnit: SpeedUnit;
  /** Preference: trailing window for the transfer panel's recent speed stats. */
  speedStatsWindowSeconds: number;
  /** Preference: cap the combined network rate of all running transfers. */
  speedLimitEnabled: boolean;
  /** Preference: decimal MB/s budget while speedLimitEnabled is on. */
  speedLimitMBps: number;
  /** Preference: bottom corner the floating transfer panel sits in. */
  transferPanelSide: TransferPanelSide;
  /** Preference: keepalive field seeded in the connect dialog. */
  defaultKeepaliveSeconds: number;
  volumes: VolumeInfo[];
  knownFolders: KnownFolders | null;
  goToOpen: boolean;
  /** Whether the in-app Settings modal is open. */
  settingsOpen: boolean;
  /** Settings tab to show when the modal next renders; Settings clears it. */
  settingsRequestedTab: SettingsTabRequest | null;
  /** Post-update release notes shown once after Crane updates. */
  whatsNew: WhatsNewPending | null;
  /** Whether the modal connection form is open. */
  quickConnectOpen: boolean;
  /** Pane the connection form will replace. */
  quickConnectPane: PaneId;
  /** Prefill for the connection dialog (retry a favorite without a stored secret). */
  quickConnectPrefill: Favorite | null;
  /** Connection currently opening; a second connection waits for it to finish. */
  connecting: ConnectionAttempt | null;
  /** Favorite being edited; the dialog switches to edit mode. */
  editingFavorite: Favorite | null;
  /** Create-favorite form is open; the dialog switches to add mode. */
  addingFavorite: boolean;
  favorites: Favorite[];
  /** Saved folder bookmarks in sidebar order, as main last listed them. */
  bookmarks: Bookmark[];
  /** Open bookmark dialog, if any. */
  bookmarkDialog: BookmarkDialogRequest | null;
  /** Open Compare Folders dialog, if any. */
  comparisonDialog: ComparisonDialogRequest | null;
  /** Sessions with an Add-to-Favorites save in flight; the header star disables. */
  savingFavoriteSessions: ReadonlySet<string>;
  /**
   * Panes whose connect flow still has a Save as Favorite save to finish. The
   * star waits for it so one connection cannot become two Favorites.
   */
  favoriteSavePanes: ReadonlySet<PaneId>;
  hostKeyPrompts: HostKeyPrompt[];
  toasts: Toast[];
  inspectorOpen: boolean;
  /** Pending permanent-delete confirmation for a remote pane. */
  confirmDelete: { paneId: PaneId; names: string[] } | null;
  /** Pending window-close or quit confirmation; counts update on repeats. */
  closePrompt: (ClosePromptRequest & { mode: "close" | "quit" }) | null;
  /** Pending confirmation before a Local pane replaces a connected server. */
  replacePanePrompt: ReplacePanePrompt | null;
  /** Unseen edited files kept when an edit upload could not finish. */
  recoveredEditsNotice: RecoveredEditsNotice | null;
  /**
   * Conflict decisions are modal: a job waits on the user, so file shortcuts
   * must idle. Mirrored from transfer.store so one guard covers every dialog.
   */
  conflictPrompts: number;
  /** The interrupted-transfer review or cleanup dialog is open. */
  recoveryDialogOpen: boolean;
}

function initialPane(backend: PaneBackend, sort?: { sortKey: SortKey; sortDir: SortDir }): PaneState {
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

let state: AppState = {
  active: "left",
  panes: { left: initialPane({ kind: "local" }), right: initialPane({ kind: "none" }) },
  showHidden: DEFAULT_PREFERENCES.showHidden,
  defaultConcurrency: DEFAULT_PREFERENCES.defaultConcurrency,
  calculateFolderSizes: DEFAULT_PREFERENCES.calculateFolderSizes,
  calculateRemoteFolderSizes: DEFAULT_PREFERENCES.calculateRemoteFolderSizes,
  defaultSortKey: DEFAULT_PREFERENCES.defaultSortKey,
  defaultSortDir: DEFAULT_PREFERENCES.defaultSortDir,
  foldersFirst: DEFAULT_PREFERENCES.foldersFirst,
  rowDensity: DEFAULT_PREFERENCES.rowDensity,
  previewMaxBytes: DEFAULT_PREFERENCES.previewMaxBytes,
  speedUnit: DEFAULT_PREFERENCES.speedUnit,
  speedStatsWindowSeconds: DEFAULT_PREFERENCES.speedStatsWindowSeconds,
  speedLimitEnabled: DEFAULT_PREFERENCES.speedLimitEnabled,
  speedLimitMBps: DEFAULT_PREFERENCES.speedLimitMBps,
  transferPanelSide: DEFAULT_PREFERENCES.transferPanelSide,
  defaultKeepaliveSeconds: DEFAULT_PREFERENCES.defaultKeepaliveSeconds,
  volumes: [],
  knownFolders: null,
  goToOpen: false,
  settingsOpen: false,
  settingsRequestedTab: null,
  whatsNew: null,
  quickConnectOpen: false,
  quickConnectPane: "right",
  quickConnectPrefill: null,
  connecting: null,
  editingFavorite: null,
  addingFavorite: false,
  favorites: [],
  bookmarks: [],
  bookmarkDialog: null,
  comparisonDialog: null,
  savingFavoriteSessions: new Set(),
  favoriteSavePanes: new Set(),
  hostKeyPrompts: [],
  toasts: [],
  inspectorOpen: false,
  confirmDelete: null,
  closePrompt: null,
  replacePanePrompt: null,
  recoveredEditsNotice: null,
  conflictPrompts: 0,
  recoveryDialogOpen: false,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
  if (typeof window === "undefined" || !window.crane?.fs?.watch) return;
  syncWatch("left");
  syncWatch("right");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useAppState(): AppState {
  return useSyncExternalStore(subscribe, () => state);
}

/** Latest state for imperative reads (keyboard handlers etc.). */
export function getState(): AppState {
  return state;
}

function setPane(id: PaneId, patch: Partial<PaneState>): void {
  state = {
    ...state,
    panes: { ...state.panes, [id]: { ...state.panes[id], ...patch } },
  };
  emit();
}

function setApp(patch: Partial<AppState>): void {
  state = { ...state, ...patch };
  emit();
}

const generation: Record<PaneId, number> = { left: 0, right: 0 };

/**
 * Latest non-quiet navigation still in flight for a pane. Close Local Pane
 * moves the right pane's state into the left slot, and the listing it was
 * waiting for no longer belongs to either slot, so the move resumes this
 * target instead of re-listing the old folder.
 */
const pendingNav: Record<PaneId, { path: string; mode: NavigateMode; toIndex?: number; gen: number } | null> = {
  left: null,
  right: null,
};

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
  /** Bumped by a reset, so a stale listing cannot clear a newer run. */
  epoch: number;
}

const autoRefresh: Record<PaneId, AutoRefreshState> = {
  left: { timer: null, firstRequestAt: null, lastFiredAt: 0, minIntervalMs: 0, dirty: false, inFlight: false, epoch: 0 },
  right: { timer: null, firstRequestAt: null, lastFiredAt: 0, minIntervalMs: 0, dirty: false, inFlight: false, epoch: 0 },
};
const lastListedAt: Record<PaneId, number> = { left: 0, right: 0 };
const watchedPath: Record<PaneId, string | null> = { left: null, right: null };
/** A failed arm target; retried only when a later listing completes (or the target changes). */
const unarmedPath: Record<PaneId, string | null | undefined> = { left: undefined, right: undefined };

export type NavigateMode = "push" | "replace" | "none";

export interface NavigateOptions {
  /** Auto refresh: keep loading/error/ops untouched and swallow failures. */
  quiet?: boolean;
}

/**
 * Resolves to true only when the listing committed (cwd/history updated).
 * `toIndex` is the history slot a Back/Forward is moving to; it moves with
 * the commit, so a vanished destination leaves the index armed for a retry.
 */
export async function navigate(
  id: PaneId,
  path: string,
  mode: NavigateMode = "push",
  toIndex?: number,
  opts: NavigateOptions = {},
): Promise<boolean> {
  const pane = state.panes[id];
  if (pane.backend.kind === "none") return false;
  const gen = ++generation[id];
  if (!opts.quiet) pendingNav[id] = { path, mode, ...(toIndex !== undefined ? { toIndex } : {}), gen };
  if (!opts.quiet) resetAutoRefresh(id);
  const samePath = pane.cwd === path;
  if (!opts.quiet) setPane(id, { loading: true, ...(samePath ? {} : { error: null }) });
  try {
    const backend = pane.backend;
    const listing =
      backend.kind === "sftp" ? await window.crane.sftp.list(backend.sessionId, path) : await window.crane.fs.list(path);
    if (gen !== generation[id]) return false;
    const prev = state.panes[id];
    if (opts.quiet && samePath && prev.availBytes === listing.availBytes && sameEntries(prev.entries, listing.entries)) {
      lastListedAt[id] = Date.now();
      // A successful re-list also retries a watcher that main could not arm.
      unarmedPath[id] = undefined;
      syncWatch(id);
      if (pendingNav[id]?.gen === gen) pendingNav[id] = null;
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
    const keepSelection = samePath;
    const pruned = keepSelection
      ? pruneSelectionToVisible(
          prev,
          visibleEntries(listing.entries, prev.sortKey, prev.sortDir, state.showHidden, state.foldersFirst),
        )
      : null;
    // A completed listing may retry an arm that failed earlier.
    unarmedPath[id] = undefined;
    setPane(id, {
      cwd: listing.path,
      entries: listing.entries,
      availBytes: listing.availBytes,
      ...(opts.quiet ? {} : { loading: false, error: null }),
      history,
      historyIndex: toIndex ?? historyIndex,
      ...(pruned ?? { selected: new Set<string>(), focused: null, anchor: null, renaming: null }),
    });
    lastListedAt[id] = Date.now();
    if (pendingNav[id]?.gen === gen) pendingNav[id] = null;
    return true;
  } catch (err) {
    if (gen !== generation[id]) return false;
    if (pendingNav[id]?.gen === gen) pendingNav[id] = null;
    if (opts.quiet) return false;
    setPane(id, { loading: false, error: { path, message: (err as Error).message } });
    return false;
  }
}

/** True while a listing is present and not pending/failed: ops target exactly what's shown. */
export function isUsable(pane: PaneState): boolean {
  return pane.view !== "terminal" && pane.backend.kind !== "none" && pane.cwd !== "" && !pane.loading && pane.error === null;
}

export function refresh(id: PaneId): void {
  const pane = state.panes[id];
  if (!pane.cwd) return;
  void window.crane.folderSize.invalidate(sizeTarget(pane.backend), pane.cwd).catch(() => {});
  void navigate(id, pane.cwd, "none");
}

/**
 * Drop any pending or running quiet refresh for a pane. Used when the pane's
 * identity changes, or a user navigation supersedes it: a listing that never
 * settles must not leave the pane unable to refresh again.
 */
function resetAutoRefresh(id: PaneId): void {
  const auto = autoRefresh[id];
  auto.epoch++;
  if (auto.timer) clearTimeout(auto.timer);
  auto.timer = null;
  auto.firstRequestAt = null;
  auto.lastFiredAt = 0;
  auto.minIntervalMs = 0;
  auto.dirty = false;
  auto.inFlight = false;
}

/**
 * Ask a pane to quietly re-list its visible folder. Calls coalesce into one
 * trailing refresh; `minIntervalMs` caps the rate for busy folder copies.
 */
export function requestAutoRefresh(id: PaneId, opts: { minIntervalMs?: number } = {}): void {
  const auto = autoRefresh[id];
  if (opts.minIntervalMs !== undefined) auto.minIntervalMs = Math.max(auto.minIntervalMs, opts.minIntervalMs);
  if (auto.inFlight) {
    auto.dirty = true;
    return;
  }
  auto.firstRequestAt ??= Date.now();
  scheduleAutoRefresh(id, AUTO_REFRESH_DEBOUNCE_MS);
}

function scheduleAutoRefresh(id: PaneId, delayMs: number): void {
  const auto = autoRefresh[id];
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
  const auto = autoRefresh[id];
  if (auto.inFlight) {
    auto.dirty = true;
    return;
  }
  const pane = state.panes[id];
  const hidden = typeof document !== "undefined" && document.hidden;
  if (pane.view === "terminal" || pane.backend.kind === "none" || !pane.cwd || hidden) {
    auto.dirty = true;
    auto.firstRequestAt = null;
    auto.minIntervalMs = 0;
    return;
  }
  if (pane.loading || pane.renaming !== null) {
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
  lastListedAt[id] = Date.now();
  auto.inFlight = true;
  const epoch = auto.epoch;
  try {
    void window.crane.folderSize.invalidate(sizeTarget(pane.backend), pane.cwd).catch(() => {});
    await navigate(id, pane.cwd, "none", undefined, { quiet: true });
  } finally {
    // A reset (backend swap or user navigation) already handed this pane to a
    // newer run; a late settle must not clear that run's in-flight flag.
    if (auto.epoch === epoch) {
      auto.inFlight = false;
      if (auto.dirty) {
        auto.dirty = false;
        auto.firstRequestAt = Date.now();
        scheduleAutoRefresh(id, AUTO_REFRESH_DEBOUNCE_MS);
      }
    }
  }
}

// The preload bridge these listeners were bound to. The app has one bridge, so
// this binds once; a test that installs a new fake window gets its own binding.
let liveRefreshBridge: Window["crane"] | null = null;

/** Bind local-folder notifications, window focus and tab visibility once. */
export function initLiveRefresh(): void {
  if (liveRefreshBridge === window.crane) return;
  liveRefreshBridge = window.crane;
  window.crane.fs.onChanged(({ path, closed }) => {
    for (const id of ["left", "right"] as const) {
      const pane = state.panes[id];
      if (pane.backend.kind !== "local" || pane.cwd !== path) continue;
      // Main lost or closed the watcher: forget it so the next listing arms a
      // fresh one instead of trusting a watch that no longer exists.
      if (closed && watchedPath[id] === path) watchedPath[id] = null;
      requestAutoRefresh(id);
    }
  });
  window.addEventListener("focus", () => {
    for (const id of ["left", "right"] as const) {
      if (state.panes[id].backend.kind !== "sftp") continue;
      if (Date.now() - lastListedAt[id] < FOCUS_REFRESH_MIN_AGE_MS) continue;
      requestAutoRefresh(id);
    }
  });
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      for (const id of ["left", "right"] as const) {
        if (autoRefresh[id].dirty) requestAutoRefresh(id);
      }
    });
  }
}

/** Point main's watcher at exactly the folder each local pane shows. */
function syncWatch(id: PaneId): void {
  if (!window.crane?.fs?.watch) return;
  const pane = state.panes[id];
  const desired = pane.backend.kind === "local" && pane.cwd ? pane.cwd : null;
  if (desired === watchedPath[id]) return;
  // A failed arm is retried by a later listing, not by unrelated state changes.
  if (desired === unarmedPath[id]) return;
  watchedPath[id] = desired;
  unarmedPath[id] = undefined;
  try {
    void window.crane.fs
      .watch(id, desired)
      .then((armed) => {
        // Main could not arm the watcher (typically the folder vanished before
        // setup). Forget the path so the next listing tries again.
        if (armed === false && watchedPath[id] === desired) {
          watchedPath[id] = null;
          unarmedPath[id] = desired;
        }
      })
      .catch(() => {});
  } catch {
    // A test harness or an old preload without the watch bridge: stay quiet.
  }
}

export function goBack(id: PaneId): void {
  const pane = state.panes[id];
  if (pane.historyIndex <= 0) return;
  void navigate(id, pane.history[pane.historyIndex - 1], "none", pane.historyIndex - 1);
}

export function goForward(id: PaneId): void {
  const pane = state.panes[id];
  if (pane.historyIndex >= pane.history.length - 1) return;
  void navigate(id, pane.history[pane.historyIndex + 1], "none", pane.historyIndex + 1);
}

export function goUp(id: PaneId): void {
  const pane = state.panes[id];
  if (!pane.cwd || pane.cwd === "/") return;
  const lib = pathLib(pane.backend);
  const parent = lib.dirname(pane.cwd);
  const from = lib.basename(pane.cwd);
  void navigate(id, parent).then(() => {
    const p = state.panes[id];
    if (p.cwd === parent && p.entries.some((e) => e.name === from)) {
      setPane(id, { focused: from, anchor: from, selected: new Set([from]) });
    }
  });
}

export function setActive(id: PaneId): void {
  if (state.active !== id) setApp({ active: id });
}

export function otherPane(id: PaneId): PaneId {
  return id === "left" ? "right" : "left";
}

export function switchPane(): void {
  if (state.panes.right.backend.kind === "none") return;
  setApp({ active: otherPane(state.active) });
}

/** True while a dialog owns the interaction and file shortcuts must idle. */
export function isModalOpen(): boolean {
  const s = state;
  return (
    s.goToOpen ||
    s.quickConnectOpen ||
    s.settingsOpen ||
    s.whatsNew !== null ||
    s.editingFavorite !== null ||
    s.addingFavorite ||
    s.bookmarkDialog !== null ||
    s.comparisonDialog !== null ||
    s.hostKeyPrompts.length > 0 ||
    s.confirmDelete !== null ||
    s.closePrompt !== null ||
    s.replacePanePrompt !== null ||
    s.conflictPrompts > 0 ||
    s.recoveryDialogOpen
  );
}

export function setSort(id: PaneId, key: SortKey): void {
  const pane = state.panes[id];
  if (pane.sortKey === key) {
    setPane(id, { sortDir: pane.sortDir === "asc" ? "desc" : "asc" });
  } else {
    setPane(id, { sortKey: key, sortDir: key === "mtime" ? "desc" : "asc" });
  }
}

function prunePaneForVisibility(pane: PaneState, showHidden: boolean, foldersFirst: boolean): PaneState {
  const visible = visibleEntries(pane.entries, pane.sortKey, pane.sortDir, showHidden, foldersFirst);
  return { ...pane, ...pruneSelectionToVisible(pane, visible) };
}

export function setShowHidden(show: boolean): void {
  setApp({
    showHidden: show,
    panes: {
      left: prunePaneForVisibility(state.panes.left, show, state.foldersFirst),
      right: prunePaneForVisibility(state.panes.right, show, state.foldersFirst),
    },
  });
  void invokeOrToast(window.crane.prefs.set({ showHidden: show }), "Couldn't save preference");
}

export function setGoToOpen(open: boolean): void {
  setApp({ goToOpen: open });
}

export function setSettingsOpen(open: boolean): void {
  setApp({ settingsOpen: open });
}

/** Open Settings on a specific tab. */
export function openSettingsTab(tab: SettingsTabRequest): void {
  setApp({ settingsOpen: true, settingsRequestedTab: tab });
}

export function clearSettingsTabRequest(): void {
  setApp({ settingsRequestedTab: null });
}

export function setWhatsNew(pending: WhatsNewPending | null): void {
  setApp({ whatsNew: pending });
}

/** Pane showing the local disk, if any. */
export function localPaneId(): PaneId | null {
  if (state.panes.left.backend.kind === "local") return "left";
  if (state.panes.right.backend.kind === "local") return "right";
  return null;
}

/**
 * Pane a new connection replaces. The right pane is the server slot: while a
 * live server holds it, a second connection replaces the selected pane, and
 * otherwise it takes the right pane unless the caller names one (the toolbar
 * shortcut).
 */
export function connectionTargetPane(explicit?: PaneId): PaneId {
  if (explicit) return explicit;
  const right = state.panes.right.backend;
  return right.kind === "sftp" && right.status === "connected" ? state.active : "right";
}

let connectionToastId: number | null = null;

/** Claim the single remote-connection slot; returns the attempt id, or null while another one opens. */
export function beginConnection(attempt: Omit<ConnectionAttempt, "id">): string | null {
  if (state.connecting) return null;
  const id = crypto.randomUUID();
  setApp({ connecting: { ...attempt, id } });
  connectionToastId = pushToast(`Connecting to ${attempt.label}…`, "info");
  return id;
}

/** False once the attempt has finished or the user cancelled it. */
export function isCurrentConnection(id: string): boolean {
  return state.connecting?.id === id;
}

/** Drop the progress toast without releasing the connection slot. */
export function dismissConnectionToast(): void {
  if (connectionToastId !== null) {
    dismissToast(connectionToastId);
    connectionToastId = null;
  }
}

/** Release the slot, unless it already belongs to a newer attempt. */
export function endConnection(id: string): void {
  if (!isCurrentConnection(id)) return;
  dismissConnectionToast();
  setApp({ connecting: null });
}

/**
 * Open the connection dialog without disturbing the active workspace pane.
 * A second connection cannot start until the current one settles, so opening
 * the dialog while connecting only explains why.
 */
export function openQuickConnect(prefill: Favorite | null = null, pane?: PaneId): void {
  const pending = state.connecting;
  if (pending) {
    pushToast(`Connecting to ${pending.label} — wait for it to finish`, "info");
    return;
  }
  setApp({ quickConnectOpen: true, quickConnectPane: connectionTargetPane(pane), quickConnectPrefill: prefill });
}

export function closeQuickConnect(): void {
  setApp({ quickConnectOpen: false, quickConnectPane: "right", quickConnectPrefill: null });
}

export function setEditingFavorite(favorite: Favorite | null): void {
  setApp({ editingFavorite: favorite });
}

export function setAddingFavorite(open: boolean): void {
  setApp({ addingFavorite: open });
}

export function setFavorites(favorites: Favorite[]): void {
  setApp({ favorites });
}

export function setBookmarks(bookmarks: Bookmark[]): void {
  setApp({ bookmarks });
}

export function setBookmarkDialog(request: BookmarkDialogRequest | null): void {
  setApp({ bookmarkDialog: request });
}

export function setComparisonDialog(request: ComparisonDialogRequest | null): void {
  setApp({ comparisonDialog: request });
}

/**
 * Re-read bookmarks from main. Their status depends on favorites, so this
 * follows every favorites reload as well as bookmark edits.
 */
export async function loadBookmarks(): Promise<void> {
  try {
    setBookmarks(await window.crane.bookmarks.list());
  } catch (err) {
    pushToast(`Couldn’t load bookmarks: ${ipcErrorMessage(err)}`);
  }
}

export function setFavoriteSaving(sessionId: string, saving: boolean): void {
  const next = new Set(state.savingFavoriteSessions);
  if (saving) next.add(sessionId);
  else next.delete(sessionId);
  setApp({ savingFavoriteSessions: next });
}

/** Mark a pane's connect flow as still saving its Favorite; the header star waits. */
export function setFavoriteSavePending(paneId: PaneId, pending: boolean): void {
  if (pending === state.favoriteSavePanes.has(paneId)) return;
  const next = new Set(state.favoriteSavePanes);
  if (pending) next.add(paneId);
  else next.delete(paneId);
  setApp({ favoriteSavePanes: next });
}

/** Point the panes showing this live session at the Favorite just created for it. */
export function linkPaneFavorite(sessionId: string, favoriteId: string): void {
  for (const id of ["left", "right"] as const) {
    const backend = state.panes[id].backend;
    if (backend.kind === "sftp" && backend.sessionId === sessionId) {
      setPane(id, { backend: { ...backend, favoriteId } });
    }
  }
}

export function setInspectorOpen(open: boolean): void {
  setApp({ inspectorOpen: open });
}

export function setConfirmDelete(pending: { paneId: PaneId; names: string[] } | null): void {
  setApp({ confirmDelete: pending });
}

export function setClosePrompt(prompt: (ClosePromptRequest & { mode: "close" | "quit" }) | null): void {
  setApp({ closePrompt: prompt });
}

export function setReplacePanePrompt(prompt: ReplacePanePrompt | null): void {
  setApp({ replacePanePrompt: prompt });
}

export function setRecoveredEditsNotice(notice: RecoveredEditsNotice | null): void {
  setApp({ recoveredEditsNotice: notice });
}

/** transfer.store mirrors its live conflict-prompt count here. */
export function setRecoveryDialogOpen(open: boolean): void {
  if (state.recoveryDialogOpen !== open) setApp({ recoveryDialogOpen: open });
}

export function setConflictPromptCount(count: number): void {
  if (state.conflictPrompts !== count) setApp({ conflictPrompts: count });
}

/**
 * Swap a pane's backend; the listing, history, and shell belong to the old one.
 * `listing`, already fetched through the new backend, becomes the first
 * listing, so a caller can check a destination before replacing the pane.
 */
export function setBackend(id: PaneId, backend: PaneBackend, listing?: DirListing): void {
  generation[id]++;
  resetAutoRefresh(id);
  if (listing) lastListedAt[id] = Date.now();
  setPane(id, {
    backend,
    loading: false,
    cwd: listing?.path ?? "",
    entries: listing?.entries ?? [],
    availBytes: listing?.availBytes ?? null,
    history: listing ? [listing.path] : [],
    historyIndex: listing ? 0 : -1,
    selected: new Set(),
    focused: null,
    anchor: null,
    renaming: null,
    error: null,
    view: "files",
    terminalId: null,
  });
}

/**
 * Close one of two Local panes. Closing the right pane just removes it;
 * closing the left moves the right pane's state into the left slot so its
 * folder, history, selection, sort, view and shell survive. The window stays
 * open and the right slot returns to Quick Connect.
 */
export function closeLocalPane(paneId: PaneId): void {
  if (isModalOpen()) return;
  const target = closeLocalPaneTarget(
    { panes: state.panes, active: state.active, connecting: state.connecting !== null },
    paneId,
  );
  if (target.kind === "none") {
    if (state.connecting) pushToast(`Connecting to ${state.connecting.label} — wait for it to finish`, "info");
    return;
  }

  if (target.paneId === "right") {
    setBackend("right", { kind: "none" });
    setActive("left");
    focusLocalPane("left");
    return;
  }

  const rightPane = state.panes.right;
  const wasLoading = rightPane.loading;
  const pending = pendingNav.right?.gen === generation.right ? pendingNav.right : null;
  const defaultSort = { sortKey: state.defaultSortKey, sortDir: state.defaultSortDir };
  // The right view unmounts while its terminal id moves to the left slot.
  if (rightPane.terminalId) handOffTerminal(rightPane.terminalId);
  // Bump both generations so a listing still in flight cannot land in the
  // slot it no longer belongs to.
  generation.left++;
  generation.right++;
  pendingNav.left = null;
  pendingNav.right = null;
  resetAutoRefresh("left");
  resetAutoRefresh("right");
  lastListedAt.left = lastListedAt.right;
  state = {
    ...state,
    active: "left",
    panes: {
      left: { ...rightPane, renaming: null, loading: false },
      right: initialPane({ kind: "none" }, defaultSort),
    },
  };
  emit();
  // Resume the listing the closed slot was waiting for (a first listing has no
  // cwd yet, so a plain refresh would leave the pane blank).
  if (pending) void navigate("left", pending.path, pending.mode, pending.toIndex);
  else if (wasLoading) refresh("left");
  focusLocalPane("left");
}

/** Focus the part of a Local pane the user acts in: its shell, or its file grid. */
function focusLocalPane(paneId: PaneId): void {
  if (state.panes[paneId].view === "terminal") focusPaneTerminal(paneId);
  else focusPaneFiles(paneId);
}

/** Which view the pane shows, and the shell it owns (set by terminal.store). */
export function setPaneTerminal(id: PaneId, patch: Partial<Pick<PaneState, "view" | "terminalId">>): void {
  setPane(id, patch);
  if (patch.view === "files" && autoRefresh[id].dirty) requestAutoRefresh(id);
}

export function updateSessionStatus(sessionId: string, status: SessionStatus, detail?: string): void {
  for (const id of ["left", "right"] as const) {
    const backend = state.panes[id].backend;
    if (backend.kind === "sftp" && backend.sessionId === sessionId) {
      setPane(id, { backend: { ...backend, status, statusDetail: detail } });
      if (status === "connected") refresh(id);
      if (status === "disconnected") setPane(id, { view: "files", terminalId: null });
    }
  }
}

export function pushHostKeyPrompt(prompt: HostKeyPrompt): void {
  setApp({ hostKeyPrompts: [...state.hostKeyPrompts, prompt] });
}

export function shiftHostKeyPrompt(): void {
  setApp({ hostKeyPrompts: state.hostKeyPrompts.slice(1) });
}

export function setRenaming(id: PaneId, name: string | null): void {
  setPane(id, { renaming: name });
}

/** Select the given names (used after ops to highlight results). */
export function selectNames(id: PaneId, names: string[]): void {
  setPane(id, {
    selected: new Set(names),
    focused: names[0] ?? null,
    anchor: names[0] ?? null,
  });
}

let toastSeq = 0;

export function pushToast(message: string, kind: Toast["kind"] = "error"): number {
  const toast = { id: ++toastSeq, message, kind };
  setApp({ toasts: [...state.toasts, toast] });
  setTimeout(() => dismissToast(toast.id), 6000);
  return toast.id;
}

export function ipcErrorMessage(err: unknown, fallback = "Operation failed"): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

/**
 * Run a renderer IPC promise, surfacing rejections as an error toast instead of
 * leaving an unhandled rejection. Returns `null` when the call fails.
 */
export async function invokeOrToast<T>(promise: Promise<T>, context?: string): Promise<T | null> {
  try {
    return await promise;
  } catch (err) {
    const detail = ipcErrorMessage(err);
    pushToast(context ? `${context}: ${detail}` : detail, "error");
    return null;
  }
}

function removeToast(id: number): void {
  setApp({ toasts: state.toasts.filter((t) => t.id !== id) });
}

/** Dismissal is an exit, not an unmount: the row stays on screen for the
 * 145ms outro (20% shorter than the 180ms entrance, DESIGN.md › Motion), then
 * removeToast drops it. Idempotent — re-dismissals and the auto timeout are
 * no-ops once the exit started. */
export function dismissToast(id: number): void {
  const toast = state.toasts.find((t) => t.id === id);
  if (!toast || toast.exiting) return;
  setApp({ toasts: state.toasts.map((t) => (t.id === id ? { ...t, exiting: true } : t)) });
  setTimeout(() => removeToast(id), 145);
}

export function selectOnly(id: PaneId, name: string): void {
  setPane(id, { selected: new Set([name]), focused: name, anchor: name });
}

export function toggleSelect(id: PaneId, name: string): void {
  const next = new Set(state.panes[id].selected);
  if (next.has(name)) next.delete(name);
  else next.add(name);
  setPane(id, { selected: next, focused: name, anchor: name });
}

/** Range-select from the anchor to `name` over the given visible order. */
export function extendTo(id: PaneId, name: string, visible: readonly Entry[]): void {
  const pane = state.panes[id];
  const anchor = pane.anchor ?? pane.focused ?? name;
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

export function selectAll(id: PaneId, visible: readonly Entry[]): void {
  setPane(id, { selected: new Set(visible.map((e) => e.name)) });
}

export function clearSelection(id: PaneId): void {
  setPane(id, { selected: new Set(), focused: null, anchor: null });
}

export function moveFocus(id: PaneId, delta: number, extend: boolean, visible: readonly Entry[]): void {
  if (visible.length === 0) return;
  const pane = state.panes[id];
  const cur = visible.findIndex((e) => e.name === pane.focused);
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

/** Adopt preferences from main at launch and on every prefs:changed event. */
export function applyPreferences(next: Preferences): void {
  const sortChanged = next.defaultSortKey !== state.defaultSortKey || next.defaultSortDir !== state.defaultSortDir;
  const hiddenChanged = next.showHidden !== state.showHidden;
  const panes = hiddenChanged
    ? {
        left: prunePaneForVisibility(state.panes.left, next.showHidden, next.foldersFirst),
        right: prunePaneForVisibility(state.panes.right, next.showHidden, next.foldersFirst),
      }
    : state.panes;
  setApp({
    panes,
    showHidden: next.showHidden,
    defaultConcurrency: next.defaultConcurrency,
    calculateFolderSizes: next.calculateFolderSizes,
    calculateRemoteFolderSizes: next.calculateRemoteFolderSizes,
    defaultSortKey: next.defaultSortKey,
    defaultSortDir: next.defaultSortDir,
    foldersFirst: next.foldersFirst,
    rowDensity: next.rowDensity,
    previewMaxBytes: next.previewMaxBytes,
    speedUnit: next.speedUnit,
    speedStatsWindowSeconds: next.speedStatsWindowSeconds,
    speedLimitEnabled: next.speedLimitEnabled,
    speedLimitMBps: next.speedLimitMBps,
    transferPanelSide: next.transferPanelSide,
    defaultKeepaliveSeconds: next.defaultKeepaliveSeconds,
  });
  if (sortChanged) {
    setPane("left", { sortKey: next.defaultSortKey, sortDir: next.defaultSortDir });
    setPane("right", { sortKey: next.defaultSortKey, sortDir: next.defaultSortDir });
  }
}

export async function initApp(): Promise<void> {
  initLiveRefresh();
  try {
    const [homeRes, foldersRes, volsRes, prefsRes] = await Promise.allSettled([
      window.crane.fs.homeDir(),
      window.crane.fs.knownFolders(),
      window.crane.fs.volumes(),
      window.crane.prefs.get(),
    ]);

    if (foldersRes.status === "fulfilled" || volsRes.status === "fulfilled") {
      setApp({
        ...(foldersRes.status === "fulfilled" ? { knownFolders: foldersRes.value } : {}),
        ...(volsRes.status === "fulfilled" ? { volumes: volsRes.value } : {}),
      });
    }
    if (foldersRes.status === "rejected") {
      pushToast(`Couldn't load sidebar folders: ${ipcErrorMessage(foldersRes.reason)}`, "error");
    }
    if (volsRes.status === "rejected") {
      pushToast(`Couldn't load volumes: ${ipcErrorMessage(volsRes.reason)}`, "error");
    }

    if (prefsRes.status === "fulfilled") {
      applyPreferences(prefsRes.value);
    } else {
      pushToast(`Couldn't load preferences: ${ipcErrorMessage(prefsRes.reason)}`, "error");
    }
    window.crane.prefs.onChange(applyPreferences);

    if (homeRes.status === "fulfilled") {
      await navigate("left", homeRes.value, "replace");
    } else {
      const message = ipcErrorMessage(homeRes.reason, "Couldn't open home folder");
      setPane("left", { loading: false, error: { path: "", message } });
      pushToast(`Couldn't open home folder: ${message}`, "error");
    }
  } catch (err) {
    const message = ipcErrorMessage(err, "Couldn't initialize app");
    setPane("left", { loading: false, error: { path: "", message } });
    pushToast(message, "error");
  }
}

export function loadVolumes(): void {
  void invokeOrToast(window.crane.fs.volumes(), "Couldn't refresh volumes").then((vols) => {
    if (vols) setApp({ volumes: vols });
  });
}

/** Eject a volume, refresh the sidebar, and move any pane inside it back Home. */
export async function ejectVolume(volume: VolumeInfo): Promise<void> {
  try {
    await window.crane.fs.eject(volume.path);
  } catch (err) {
    pushToast((err as Error).message);
    loadVolumes();
    return;
  }
  pushToast(`Ejected “${volume.name}”`, "success");
  for (const id of ["left", "right"] as const) {
    const pane = state.panes[id];
    if (pane.backend.kind !== "local") continue;
    if (pane.cwd !== volume.path && !pane.cwd.startsWith(`${volume.path}/`)) continue;
    const home = state.knownFolders?.home;
    if (home) void navigate(id, home, "replace");
  }
  loadVolumes();
}
