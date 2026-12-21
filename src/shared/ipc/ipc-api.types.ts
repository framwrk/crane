import type { AgentPrompt, AgentPromptAnswer, AgentSetup, AgentStatus, PaneReport } from "../agent/agent.types";
import type { Bookmark, BookmarkAddResult, BookmarkInput } from "../bookmark/bookmark.types";
import type { CommandId, KeybindingsState } from "../keybindings/keybinding.types";
import type {
  ComparisonExecuteRequest,
  ComparisonExecuteResult,
  ComparisonPage,
  ComparisonRequest,
  ComparisonStartResult,
  ComparisonSummary,
} from "../comparison/comparison.types";
import type { ConflictAction, ConflictPrompt, TransferJobSnapshot, TransferRequest } from "../transfer/transfer.types";
import type { ConnectProfile, ConnectResult, HostKeyPrompt, SessionStatusEvent } from "../sftp/sftp.types";
import type { ContextMenuItem, IpcResult } from "./ipc.types";
import type { DirListing, KnownFolders, PreviewData, VolumeInfo } from "../fs/fs.types";
import type { EditEventPayload, RecoveredEditsNotice } from "../edit/edit.types";
import type { Favorite, FavoriteInput, FavoriteSecret } from "../favorite/favorite.types";
import type {
  InterruptedTransfer,
  RecoveryCleanupResult,
  RecoveryDecision,
  RecoveryResumeResult,
  RecoveryReviewResult,
  RecoverySecrets,
} from "../transfer/transfer-recovery.types";
import type { TerminalDataEvent, TerminalExitEvent } from "../terminal/terminal.types";
import type { UpdateDownloadState, UpdateInfo } from "../update/update.types";
import type { AppInfo } from "../app/app.types";
import type { Preferences } from "../prefs/prefs.types";
import type { SizeTarget } from "../fs/fs.types";
import type { WhatsNewPending } from "../changelog/changelog.types";

/** How the File → Disconnect from Server item was invoked. */
export interface CloseRequestPayload {
  /** True only for a real menu accelerator, never for a mouse click. */
  triggeredByAccelerator: boolean;
  /** True when Disconnect from Server still holds ⌘W. */
  ownsCloseKey: boolean;
}

/** Live work counts shown in the close or quit confirmation. */
export interface ClosePromptCounts {
  remote: number;
  transfers: number;
  editedFiles: number;
  /**
   * How many of `transfers` Quit saves for the next launch instead of
   * cancelling. Closing the window never keeps them, so it is ignored there.
   */
  keptTransfers?: number;
}

/** A close or quit confirmation sent to the renderer, with its acknowledgement id. */
export interface ClosePromptRequest extends ClosePromptCounts {
  requestId: string;
}

/** Local Finder paths the destination cannot take, resolved on the real filesystem. */
export interface LocalDropIdentity {
  /** False when the destination could not be resolved; the drop must be refused. */
  resolved: boolean;
  /** Items that already live in the destination folder. */
  sameFolder: string[];
  /** Folders that equal or contain the destination folder. */
  containers: string[];
}

/**
 * The contextBridge surface exposed as window.crane.
 * Pure types only — implemented in src/preload, consumed by the renderer.
 */
export interface CraneApi {
  fs: {
    list(dirPath: string): Promise<DirListing>;
    homeDir(): Promise<string>;
    knownFolders(): Promise<KnownFolders>;
    volumes(): Promise<VolumeInfo[]>;
    /** Eject a mounted volume; rejects for the boot volume and unknown paths. */
    eject(path: string): Promise<void>;
    /** Create "untitled folder" (auto-numbered) in parentDir; returns its path. */
    mkdirUnique(parentDir: string): Promise<string>;
    /** Rename; rejects with EEXIST rather than overwriting. */
    rename(from: string, to: string): Promise<void>;
    trash(paths: string[]): Promise<void>;
    /** Move sources into destDir; rejects with EEXIST rather than overwriting. */
    move(sources: string[], destDir: string): Promise<string[]>;
    reveal(p: string): Promise<void>;
    open(p: string): Promise<void>;
    readPreview(p: string, maxBytes: number): Promise<PreviewData>;
    /** Watch one pane's visible folder; null stops watching that pane.
     *  Resolves false when the folder could not be watched. */
    watch(owner: "left" | "right", path: string | null): Promise<boolean>;
    /** Local filesystem changes for a watched folder; returns unsubscribe.
     *  `closed` marks a watcher main lost, so the renderer can arm a new one. */
    onChanged(cb: (e: { path: string; closed?: boolean }) => void): () => void;
  };
  sftp: {
    connect(profile: ConnectProfile, attemptId?: string): Promise<ConnectResult>;
    /** Abandon an in-flight connect started with the same attempt id. */
    cancelConnect(attemptId: string): Promise<void>;
    disconnect(sessionId: string): Promise<void>;
    reconnect(sessionId: string): Promise<void>;
    list(sessionId: string, dirPath: string): Promise<DirListing>;
    /** Create "untitled folder" (auto-numbered); returns the created name. */
    mkdirUnique(sessionId: string, dirPath: string): Promise<string>;
    /** Rename; rejects with EEXIST rather than overwriting. */
    rename(sessionId: string, from: string, to: string): Promise<void>;
    /** Recursive delete; symlinks unlinked, never followed. */
    remove(sessionId: string, paths: string[]): Promise<void>;
    chmod(sessionId: string, p: string, mode: number): Promise<void>;
    readPreview(sessionId: string, p: string, maxBytes: number): Promise<PreviewData>;
    /** Subscribe to session status changes; returns unsubscribe. */
    onStatus(cb: (event: SessionStatusEvent) => void): () => void;
  };
  edit: {
    /** Download to temp + open in default editor; re-uploads on save. */
    open(sessionId: string, remotePath: string): Promise<string>;
    onEvent(cb: (event: EditEventPayload) => void): () => void;
    /** Unseen edited files kept when uploads could not finish. */
    recoveredNotice(): Promise<RecoveredEditsNotice | null>;
    onRecoveredNotice(cb: (notice: RecoveredEditsNotice | null) => void): () => void;
    revealRecovered(): Promise<void>;
    /** Mark these recoveries as seen. */
    dismissRecovered(ids: string[]): Promise<void>;
  };
  terminal: {
    /** Dial a shell for the pane's file session; output arrives via onData. */
    open(terminalId: string, sessionId: string, cols: number, rows: number): Promise<void>;
    /** Dial the local pane's login shell in cwd; output arrives via onData. */
    openLocal(terminalId: string, cwd: string, cols: number, rows: number): Promise<void>;
    write(terminalId: string, data: string): void;
    resize(terminalId: string, cols: number, rows: number): void;
    /** Ends the shell; no exit event follows. */
    close(terminalId: string): Promise<void>;
    onData(cb: (event: TerminalDataEvent) => void): () => void;
    onExit(cb: (event: TerminalExitEvent) => void): () => void;
    /** File → Toggle Terminal (⌃`) for the active pane. */
    onToggleRequest(cb: () => void): () => void;
  };
  transfer: {
    enqueue(request: TransferRequest): Promise<string>;
    pause(id: string): Promise<void>;
    resume(id: string): Promise<void>;
    cancel(id: string): Promise<void>;
    pauseItem(id: string, name: string): Promise<void>;
    resumeItem(id: string, name: string): Promise<void>;
    cancelItem(id: string, name: string): Promise<void>;
    retry(id: string): Promise<void>;
    remove(id: string): Promise<void>;
    resolveConflict(id: string, action: ConflictAction, applyToAll: boolean): Promise<void>;
    snapshots(): Promise<TransferJobSnapshot[]>;
    /** Which Finder paths a local destination cannot take, by real folder identity. */
    localDropIdentity(paths: string[], destDir: string): Promise<LocalDropIdentity>;
    onUpdate(cb: (snapshot: TransferJobSnapshot) => void): () => void;
    onConflict(cb: (prompt: ConflictPrompt) => void): () => void;
    /** Absolute path of a Finder-dragged file, or "" when it has none. */
    pathForFile(file: File): string;
  };
  transferRecovery: {
    /** Unfinished jobs from an earlier run, oldest first. Never connects or writes files. */
    list(): Promise<InterruptedTransfer[]>;
    /**
     * Reconnect both sides through the normal sign-in and host-key/TLS checks,
     * then check the saved file list without writing anything. `secrets` are
     * one-time and never stored.
     */
    review(id: string, secrets?: RecoverySecrets): Promise<RecoveryReviewResult>;
    /** Stop or close a review and disconnect its sessions. */
    cancelReview(id: string): Promise<void>;
    /** Resume the reviewed job; every conflict needs a decision. */
    resume(id: string, decisions: Record<string, RecoveryDecision>): Promise<RecoveryResumeResult>;
    /** Remove the record after removing its known partial files; kept as cleanup-pending when that fails. */
    discard(id: string, secrets?: RecoverySecrets): Promise<RecoveryCleanupResult>;
    /** Try a cleanup-pending job's partial files again. */
    retryCleanup(id: string, secrets?: RecoverySecrets): Promise<RecoveryCleanupResult>;
    /** Remove the record without touching any file. */
    forget(id: string): Promise<void>;
  };
  favorites: {
    list(): Promise<Favorite[]>;
    /** secret: undefined = keep, null = clear, string/object = replace. */
    save(input: FavoriteInput, secret?: FavoriteSecret | null): Promise<Favorite>;
    remove(id: string): Promise<void>;
    reorder(ids: string[]): Promise<void>;
    /** Connects main-side with the stored secret; ENOSECRET if none. */
    connect(id: string, attemptId?: string): Promise<ConnectResult & { favorite: Favorite }>;
    /** Dial once and disconnect, so a new favorite can be validated before saving. */
    test(profile: ConnectProfile): Promise<void>;
    /** Save the live session's profile; the secret is read in main and never sent here. */
    saveSession(sessionId: string, localPath?: string): Promise<{ favorite: Favorite; created: boolean }>;
  };
  bookmarks: {
    /** Saved folders in manual order, each with its current availability. */
    list(): Promise<Bookmark[]>;
    /** Returns the existing bookmark (created: false) when the target is already saved. */
    add(input: BookmarkInput): Promise<BookmarkAddResult>;
    rename(id: string, label: string): Promise<Bookmark>;
    /** Deletes only the bookmark, never its favorite or files. */
    remove(id: string): Promise<void>;
    /** Listed ids move to the front in that order; the rest follow unchanged. */
    reorder(ids: string[]): Promise<void>;
    /** Point a remote bookmark at a favorite; rejects with EEXIST when that target is already saved. */
    reassign(id: string, favoriteId: string): Promise<Bookmark>;
  };
  agent: {
    status(): Promise<AgentStatus>;
    /** Copy-ready lines for adding Crane to an agent app. */
    setup(): Promise<AgentSetup>;
    /** Prompts still waiting for an answer. */
    prompts(): Promise<AgentPrompt[]>;
    respond(requestId: string, answer: AgentPromptAnswer): Promise<void>;
    /** Disconnect one agent; its unfinished transfers pass to the user. */
    disconnect(agentId: string): Promise<void>;
    /** What the panes show, for the get_panes tool. */
    reportPanes(reports: PaneReport[]): Promise<void>;
    onChange(cb: (status: AgentStatus) => void): () => void;
    onPrompt(cb: (prompt: AgentPrompt) => void): () => void;
    onPromptClosed(cb: (requestId: string) => void): () => void;
    /** An agent changed favorites or bookmarks. */
    onLibraryChanged(cb: () => void): () => void;
  };
  hostKeys: {
    /** Subscribe to TOFU verification prompts; returns unsubscribe. */
    onVerify(cb: (prompt: HostKeyPrompt) => void): () => void;
    respond(requestId: string, trust: boolean): Promise<void>;
  };
  app: {
    /** Runtime versions and platform details for Settings → About. */
    info(): Promise<AppInfo>;
    /** Manual check; resolves with info when an update exists, else null. */
    checkForUpdate(): Promise<UpdateInfo | null>;
    /**
     * Download and verify the release DMG; resolves with the IPC envelope so
     * the renderer can read the error code across contextBridge.
     */
    downloadUpdate(info: UpdateInfo): Promise<IpcResult<string>>;
    /**
     * Open the verified installer for `version` and quit Crane. Returns the
     * IPC envelope so busy/download-required codes survive contextBridge.
     */
    installUpdate(version: string): Promise<IpcResult<void>>;
    openExternal(url: string): Promise<void>;
    revealLog(): Promise<void>;
    /** Absolute path of the SQLite file, so it can be opened outside Crane. */
    databasePath(): Promise<string>;
    /** Post-update release notes due at this launch, or null. */
    whatsNewPending(): Promise<WhatsNewPending | null>;
    /** Record that the post-update notes were shown. */
    whatsNewSeen(): Promise<void>;
    onUpdateAvailable(cb: (info: UpdateInfo) => void): () => void;
    /** Subscribe to in-app DMG download progress; returns unsubscribe. */
    onUpdateDownloadState(cb: (state: UpdateDownloadState) => void): () => void;
  };
  comparison: {
    /**
     * Validate both folders and start a read-only scan. Refusals (unsupported
     * protocol, same or nested folders, missing root) resolve with ok: false.
     */
    start(request: ComparisonRequest): Promise<ComparisonStartResult>;
    /** Stop a scan; a canceled comparison never becomes executable. */
    cancel(comparisonId: string): Promise<ComparisonSummary>;
    summary(comparisonId: string): Promise<ComparisonSummary>;
    /** Up to `limit` rows (at most 1000) from `offset`, in discovery order. */
    page(comparisonId: string, offset: number, limit: number): Promise<ComparisonPage>;
    /** Forget a comparison and its rows. */
    release(comparisonId: string): Promise<void>;
    /**
     * Queue the selected rows of a complete comparison for copying. Uses the
     * comparison up whether or not the copy is accepted.
     */
    execute(request: ComparisonExecuteRequest): Promise<ComparisonExecuteResult>;
    /** Throttled progress and final statuses; returns unsubscribe. */
    onProgress(cb: (summary: ComparisonSummary) => void): () => void;
  };
  folderSize: {
    /**
     * Total apparent bytes under a folder. Resolves null when the request was
     * cancelled before it started; cached results come back immediately.
     */
    get(target: SizeTarget, path: string): Promise<number | null>;
    /** Drop a request that hasn't started yet (row scrolled out of view). */
    cancel(target: SizeTarget, path: string): Promise<void>;
    /** Forget cached totals for a folder and everything under it. */
    invalidate(target: SizeTarget, path: string): Promise<void>;
  };
  prefs: {
    get(): Promise<Preferences>;
    /** Merges a patch; resolves with the full new set. */
    set(patch: Partial<Preferences>): Promise<Preferences>;
    /** Subscribe to changes from any window; returns unsubscribe. */
    onChange(cb: (prefs: Preferences) => void): () => void;
  };
  keybindings: {
    get(): Promise<KeybindingsState>;
    /** Persist one command's shortcut, or null to unassign it; rejects with EKEYBINDING when invalid. */
    set(id: CommandId, key: string | null): Promise<void>;
    /** Delete one command's overrides, restoring its defaults. */
    reset(id: CommandId): Promise<void>;
    /** Delete every override. */
    resetAll(): Promise<void>;
    /** Create keybindings.json when missing, then open it. */
    open(): Promise<void>;
    /** While true, menu accelerators for the customizable menu items are suspended. */
    setRecording(active: boolean): Promise<void>;
    /** Subscribe to effective-binding changes; returns unsubscribe. */
    onChange(cb: (state: KeybindingsState) => void): () => void;
  };
  window: {
    /** Main window only: Disconnect from Server (⌘W or the File menu). */
    onCloseRequest(cb: (payload: CloseRequestPayload) => void): () => void;
    /** Main → renderer: confirm closing the window; payload has live counts and a request id. */
    onConfirmCloseRequest(cb: (request: ClosePromptRequest) => void): () => void;
    /** Renderer → main: the prompt was displayed, so main need not fall back to a native dialog. */
    acknowledgePrompt(requestId: string): Promise<void>;
    /** Renderer → main: the user dismissed the prompt. */
    cancelPrompt(requestId: string): Promise<void>;
    /** Renderer → main: the user confirmed closing the window. */
    confirmClose(requestId: string): Promise<void>;
    /** Main → renderer: confirm quitting Crane; payload has live counts and a request id. */
    onConfirmQuitRequest(cb: (request: ClosePromptRequest) => void): () => void;
    /** Renderer → main: the user confirmed quitting. */
    confirmQuit(requestId: string): Promise<void>;
    /** Renderer → main: close the window through its guard. */
    close(): Promise<void>;
    /** Main → renderer: fixed ⌘W was pressed; ignore it while a modal is open. */
    onCloseWindowRequest(cb: () => void): () => void;
    /** main → renderer: open the Settings modal. */
    onSettingsOpen(cb: () => void): () => void;
    /** Current key-focus state, for the first paint. */
    isFocused(): Promise<boolean>;
    /** Subscribe to key-focus changes; returns unsubscribe. */
    onFocusChange(cb: (focused: boolean) => void): () => void;
  };
  appearance: {
    /** Current macOS accent colour as RRGGBBAA. */
    accentColor(): Promise<string>;
    /** Subscribe to accent changes; returns unsubscribe. */
    onAccentColorChange(cb: (color: string) => void): () => void;
  };
  ui: {
    /** Native context menu; resolves with the clicked item id, or null. */
    contextMenu(items: ContextMenuItem[]): Promise<string | null>;
    /** Native open-file dialog; resolves with a path or null. */
    pickFile(title: string): Promise<string | null>;
    /** Keep the File menu's Open New Local Pane item and ⌘W label in sync. */
    setMenuState(state: { canOpenLocalPane: boolean; closeLocalPane: boolean }): void;
  };
  pane: {
    /** Main → renderer: File → Open New Local Pane was chosen. */
    onOpenLocalRequest(cb: () => void): () => void;
  };
}
