import type { ConnectionProtocol, HostKeyPrompt } from "@shared/sftp/sftp.types";
import type { KnownFolders, SortDir, SortKey, VolumeInfo } from "@shared/fs/fs.types";
import type { PaneId, PaneState } from "./pane-browsing";
import type { Preferences, RowDensity, SpeedUnit, TransferPanelSide } from "@shared/prefs/prefs.types";
import { createPaneBrowsing, initialPane, prunePaneForVisibility } from "./pane-browsing";
import { focusPaneFiles, focusPaneTerminal } from "../lib/pane-focus.utils";
import type { Bookmark } from "@shared/bookmark/bookmark.types";
import type { ClosePromptRequest } from "@shared/ipc/ipc-api.types";
import { DEFAULT_PREFERENCES } from "@shared/prefs/prefs.constants";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { Favorite } from "@shared/favorite/favorite.types";
import type { RecoveredEditsNotice } from "@shared/edit/edit.types";
import type { WhatsNewPending } from "@shared/changelog/changelog.types";
import { closeLocalPaneTarget } from "../lib/local-pane.utils";
import { useSyncExternalStore } from "react";

// Pane browsing lives in its own module; the rest of the renderer imports it from here.
export { isUsable, pathLib, sizeTarget } from "./pane-browsing";
export type { PaneBackend, PaneId, PaneState } from "./pane-browsing";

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
  paneBrowsing.syncWatches();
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

const paneBrowsing = createPaneBrowsing({
  panes: () => state.panes,
  publish: (panes, active) => setApp(active ? { panes, active } : { panes }),
  preferences: () => state,
});

export const {
  navigate,
  refresh,
  goBack,
  goForward,
  goUp,
  setBackend,
  linkPaneFavorite,
  updateSessionStatus,
  setPaneTerminal,
  requestAutoRefresh,
  initLiveRefresh,
  setSort,
  setRenaming,
  selectNames,
  selectOnly,
  toggleSelect,
  extendTo,
  selectAll,
  clearSelection,
  moveFocus,
} = paneBrowsing;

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

  paneBrowsing.movePane("right", "left");
  focusLocalPane("left");
}

/** Focus the part of a Local pane the user acts in: its shell, or its file grid. */
function focusLocalPane(paneId: PaneId): void {
  if (state.panes[paneId].view === "terminal") focusPaneTerminal(paneId);
  else focusPaneFiles(paneId);
}

export function pushHostKeyPrompt(prompt: HostKeyPrompt): void {
  setApp({ hostKeyPrompts: [...state.hostKeyPrompts, prompt] });
}

export function shiftHostKeyPrompt(): void {
  setApp({ hostKeyPrompts: state.hostKeyPrompts.slice(1) });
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
