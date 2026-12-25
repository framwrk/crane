import type { AgentPrompt, AgentPromptAnswer, AgentSetup, AgentStatus, PaneReport } from "../agent/agent.types";
import type { Bookmark, BookmarkAddResult, BookmarkInput } from "../bookmark/bookmark.types";
import type { ClosePromptRequest, CloseRequestPayload, LocalDropIdentity } from "./ipc-api.types";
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
import type { DirListing, KnownFolders, PreviewData, SizeTarget, VolumeInfo } from "../fs/fs.types";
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
import { type IpcApi, type IpcDefinition, call, envelopeCall, event, send } from "./ipc-definition";
import type { TerminalDataEvent, TerminalExitEvent } from "../terminal/terminal.types";
import type { UpdateDownloadState, UpdateInfo } from "../update/update.types";
import type { AppInfo } from "../app/app.types";
import type { ContextMenuItem } from "./ipc.types";
import type { Preferences } from "../prefs/prefs.types";
import type { WhatsNewPending } from "../changelog/changelog.types";

/**
 * Every call and event between the renderer and main, defined once under the
 * name it has on `window.crane`. The preload and `CraneApi` are built from this
 * table, and handlers and senders in main are checked against it. A new call
 * needs an entry here and one handler.
 */
export const ipcContract = {
  fs: {
    list: call<[dirPath: string], DirListing>("fs:list", 1),
    homeDir: call<[], string>("fs:homeDir", 0),
    knownFolders: call<[], KnownFolders>("fs:knownFolders", 0),
    volumes: call<[], VolumeInfo[]>("fs:volumes", 0),
    /** Eject a mounted volume; rejects for the boot volume and unknown paths. */
    eject: call<[path: string], void>("fs:eject", 1),
    /** Create "untitled folder" (auto-numbered) in parentDir; returns its path. */
    mkdirUnique: call<[parentDir: string], string>("fs:mkdirUnique", 1),
    /** Rename; rejects with EEXIST rather than overwriting. */
    rename: call<[from: string, to: string], void>("fs:rename", 2),
    trash: call<[paths: string[]], void>("fs:trash", 1),
    /** Move sources into destDir; rejects with EEXIST rather than overwriting. */
    move: call<[sources: string[], destDir: string], string[]>("fs:move", 2),
    reveal: call<[p: string], void>("fs:reveal", 1),
    open: call<[p: string], void>("fs:open", 1),
    readPreview: call<[p: string, maxBytes: number], PreviewData>("fs:readPreview", 2),
    /** Watch one pane's visible folder; null stops watching that pane.
     *  Resolves false when the folder could not be watched. */
    watch: call<[owner: "left" | "right", path: string | null], boolean>("fs:watch", 2),
    /** Local filesystem changes for a watched folder; returns unsubscribe.
     *  `closed` marks a watcher main lost, so the renderer can arm a new one. */
    onChanged: event<[change: { path: string; closed?: boolean }]>("fs:changed"),
  },
  sftp: {
    connect: call<[profile: ConnectProfile, attemptId?: string], ConnectResult>("sftp:connect", 2),
    /** Abandon an in-flight connect started with the same attempt id. */
    cancelConnect: call<[attemptId: string], void>("sftp:cancelConnect", 1),
    disconnect: call<[sessionId: string], void>("sftp:disconnect", 1),
    reconnect: call<[sessionId: string], void>("sftp:reconnect", 1),
    list: call<[sessionId: string, dirPath: string], DirListing>("sftp:list", 2),
    /** Create "untitled folder" (auto-numbered); returns the created name. */
    mkdirUnique: call<[sessionId: string, dirPath: string], string>("sftp:mkdirUnique", 2),
    /** Rename; rejects with EEXIST rather than overwriting. */
    rename: call<[sessionId: string, from: string, to: string], void>("sftp:rename", 3),
    /** Recursive delete; symlinks unlinked, never followed. */
    remove: call<[sessionId: string, paths: string[]], void>("sftp:remove", 2),
    chmod: call<[sessionId: string, p: string, mode: number], void>("sftp:chmod", 3),
    readPreview: call<[sessionId: string, p: string, maxBytes: number], PreviewData>("sftp:readPreview", 3),
    /** Subscribe to session status changes; returns unsubscribe. */
    onStatus: event<[event: SessionStatusEvent]>("sftp:status"),
  },
  edit: {
    /** Download to temp + open in default editor; re-uploads on save. */
    open: call<[sessionId: string, remotePath: string], string>("edit:open", 2),
    /** Re-upload notifications. */
    onEvent: event<[event: EditEventPayload]>("edit:event"),
    /** Unseen edited files kept when uploads could not finish. */
    recoveredNotice: call<[], RecoveredEditsNotice | null>("edit:recoveredNotice", 0),
    /** Edited files were added. */
    onRecoveredNotice: event<[notice: RecoveredEditsNotice | null]>("edit:recoveredNoticeChanged"),
    revealRecovered: call<[], void>("edit:revealRecovered", 0),
    /** Mark these recoveries as seen. */
    dismissRecovered: call<[ids: string[]], void>("edit:dismissRecovered", 1),
  },
  terminal: {
    /** Dial a shell for the pane's file session; output arrives via onData. */
    open: call<[terminalId: string, sessionId: string, cols: number, rows: number], void>("terminal:open", 4),
    /** Dial the local pane's login shell in cwd; output arrives via onData. */
    openLocal: call<[terminalId: string, cwd: string, cols: number, rows: number], void>("terminal:openLocal", 4),
    write: send<[terminalId: string, data: string]>("terminal:write", 2),
    resize: send<[terminalId: string, cols: number, rows: number]>("terminal:resize", 3),
    /** Ends the shell; no exit event follows. */
    close: call<[terminalId: string], void>("terminal:close", 1),
    /** Terminal output. */
    onData: event<[event: TerminalDataEvent]>("terminal:data"),
    /** The shell exited or its connection dropped. */
    onExit: event<[event: TerminalExitEvent]>("terminal:exit"),
    /** File → Toggle Terminal (⌃`) for the active pane. */
    onToggleRequest: event<[]>("terminal:toggleRequest"),
  },
  transfer: {
    enqueue: call<[request: TransferRequest], string>("transfer:enqueue", 1),
    pause: call<[id: string], void>("transfer:pause", 1),
    resume: call<[id: string], void>("transfer:resume", 1),
    cancel: call<[id: string], void>("transfer:cancel", 1),
    pauseItem: call<[id: string, name: string], void>("transfer:pauseItem", 2),
    resumeItem: call<[id: string, name: string], void>("transfer:resumeItem", 2),
    cancelItem: call<[id: string, name: string], void>("transfer:cancelItem", 2),
    retry: call<[id: string], void>("transfer:retry", 1),
    remove: call<[id: string], void>("transfer:remove", 1),
    resolveConflict: call<[id: string, action: ConflictAction, applyToAll: boolean], void>("transfer:resolveConflict", 3),
    snapshots: call<[], TransferJobSnapshot[]>("transfer:snapshots", 0),
    /** Which Finder paths a local destination cannot take, by real folder identity. */
    localDropIdentity: call<[paths: string[], destDir: string], LocalDropIdentity>("transfer:localDropIdentity", 2),
    /** Job snapshots. */
    onUpdate: event<[snapshot: TransferJobSnapshot]>("transfer:update"),
    /** Conflict prompts. */
    onConflict: event<[prompt: ConflictPrompt]>("transfer:conflict"),
  },
  transferRecovery: {
    /** Unfinished jobs from an earlier run, oldest first. Never connects or writes files. */
    list: call<[], InterruptedTransfer[]>("transferRecovery:list", 0),
    /**
     * Reconnect both sides through the normal sign-in and host-key/TLS checks,
     * then check the saved file list without writing anything. `secrets` are
     * one-time and never stored.
     */
    review: call<[id: string, secrets?: RecoverySecrets], RecoveryReviewResult>("transferRecovery:review", 2),
    /** Stop or close a review and disconnect its sessions. */
    cancelReview: call<[id: string], void>("transferRecovery:cancelReview", 1),
    /** Resume the reviewed job; every conflict needs a decision. */
    resume: call<[id: string, decisions: Record<string, RecoveryDecision>], RecoveryResumeResult>("transferRecovery:resume", 2),
    /** Remove the record after removing its known partial files; kept as cleanup-pending when that fails. */
    discard: call<[id: string, secrets?: RecoverySecrets], RecoveryCleanupResult>("transferRecovery:discard", 2),
    /** Try a cleanup-pending job's partial files again. */
    retryCleanup: call<[id: string, secrets?: RecoverySecrets], RecoveryCleanupResult>("transferRecovery:retryCleanup", 2),
    /** Remove the record without touching any file. */
    forget: call<[id: string], void>("transferRecovery:forget", 1),
  },
  favorites: {
    list: call<[], Favorite[]>("favorites:list", 0),
    /** secret: undefined = keep, null = clear, string/object = replace. */
    save: call<[input: FavoriteInput, secret?: FavoriteSecret | null], Favorite>("favorites:save", 2),
    remove: call<[id: string], void>("favorites:remove", 1),
    reorder: call<[ids: string[]], void>("favorites:reorder", 1),
    /** Connects main-side with the stored secret; ENOSECRET if none. */
    connect: call<[id: string, attemptId?: string], ConnectResult & { favorite: Favorite }>("favorites:connect", 2),
    /** Dial once and disconnect, so a new favorite can be validated before saving. */
    test: call<[profile: ConnectProfile], void>("favorites:test", 1),
    /** Save the live session's profile; the secret is read in main and never sent here. */
    saveSession: call<[sessionId: string, localPath?: string], { favorite: Favorite; created: boolean }>(
      "favorites:saveSession",
      2,
    ),
  },
  bookmarks: {
    /** Saved folders in manual order, each with its current availability. */
    list: call<[], Bookmark[]>("bookmarks:list", 0),
    /** Returns the existing bookmark (created: false) when the target is already saved. */
    add: call<[input: BookmarkInput], BookmarkAddResult>("bookmarks:add", 1),
    rename: call<[id: string, label: string], Bookmark>("bookmarks:rename", 2),
    /** Deletes only the bookmark, never its favorite or files. */
    remove: call<[id: string], void>("bookmarks:remove", 1),
    /** Listed ids move to the front in that order; the rest follow unchanged. */
    reorder: call<[ids: string[]], void>("bookmarks:reorder", 1),
    /** Point a remote bookmark at a favorite; rejects with EEXIST when that target is already saved. */
    reassign: call<[id: string, favoriteId: string], Bookmark>("bookmarks:reassign", 2),
  },
  agent: {
    status: call<[], AgentStatus>("agent:status", 0),
    /** Copy-ready lines for adding Crane to an agent app. */
    setup: call<[], AgentSetup>("agent:setup", 0),
    /** Prompts still waiting for an answer. */
    prompts: call<[], AgentPrompt[]>("agent:prompts", 0),
    respond: call<[requestId: string, answer: AgentPromptAnswer], void>("agent:respond", 2),
    /** Disconnect one agent; its unfinished transfers pass to the user. */
    disconnect: call<[agentId: string], void>("agent:disconnect", 1),
    /** What the panes show, for the get_panes tool. */
    reportPanes: call<[reports: PaneReport[]], void>("agent:report-panes", 1),
    /** Agent access status changed. */
    onChange: event<[status: AgentStatus]>("agent:changed"),
    /** An agent needs the user's answer. */
    onPrompt: event<[prompt: AgentPrompt]>("agent:prompt"),
    /** A prompt was answered elsewhere or timed out. */
    onPromptClosed: event<[requestId: string]>("agent:prompt-closed"),
    /** An agent changed favorites or bookmarks. */
    onLibraryChanged: event<[]>("agent:library-changed"),
  },
  hostKeys: {
    /** Subscribe to TOFU verification prompts; returns unsubscribe. */
    onVerify: event<[prompt: HostKeyPrompt]>("hostkeys:verify"),
    respond: call<[requestId: string, trust: boolean], void>("hostkeys:respond", 2),
  },
  app: {
    /** Runtime versions and platform details for Settings → About. */
    info: call<[], AppInfo>("app:info", 0),
    /** Manual check; resolves with info when an update exists, else null. */
    checkForUpdate: call<[], UpdateInfo | null>("app:checkForUpdate", 0),
    /**
     * Download and verify the release DMG; resolves with the IPC envelope so
     * the renderer can read the error code across contextBridge.
     */
    downloadUpdate: envelopeCall<[info: UpdateInfo], string>("app:downloadUpdate", 1),
    /**
     * Open the verified installer for `version` and quit Crane. Returns the
     * IPC envelope so busy/download-required codes survive contextBridge.
     */
    installUpdate: envelopeCall<[version: string], void>("app:installUpdate", 1),
    openExternal: call<[url: string], void>("app:openExternal", 1),
    revealLog: call<[], void>("app:revealLog", 0),
    /** Absolute path of the SQLite file, so it can be opened outside Crane. */
    databasePath: call<[], string>("app:databasePath", 0),
    /** Post-update release notes due at this launch, or null. */
    whatsNewPending: call<[], WhatsNewPending | null>("app:whatsNewPending", 0),
    /** Record that the post-update notes were shown. */
    whatsNewSeen: call<[], void>("app:whatsNewSeen", 0),
    /** A newer release exists. */
    onUpdateAvailable: event<[info: UpdateInfo]>("app:updateAvailable"),
    /** Subscribe to in-app DMG download progress; returns unsubscribe. */
    onUpdateDownloadState: event<[state: UpdateDownloadState]>("app:updateDownloadState"),
  },
  comparison: {
    /**
     * Validate both folders and start a read-only scan. Refusals (unsupported
     * protocol, same or nested folders, missing root) resolve with ok: false.
     */
    start: call<[request: ComparisonRequest], ComparisonStartResult>("comparison:start", 1),
    /** Stop a scan; a canceled comparison never becomes executable. */
    cancel: call<[comparisonId: string], ComparisonSummary>("comparison:cancel", 1),
    summary: call<[comparisonId: string], ComparisonSummary>("comparison:summary", 1),
    /** Up to `limit` rows (at most 1000) from `offset`, in discovery order. */
    page: call<[comparisonId: string, offset: number, limit: number], ComparisonPage>("comparison:page", 3),
    /** Forget a comparison and its rows. */
    release: call<[comparisonId: string], void>("comparison:release", 1),
    /**
     * Queue the selected rows of a complete comparison for copying. Uses the
     * comparison up whether or not the copy is accepted.
     */
    execute: call<[request: ComparisonExecuteRequest], ComparisonExecuteResult>("comparison:execute", 1),
    /** Throttled progress and final statuses; returns unsubscribe. */
    onProgress: event<[summary: ComparisonSummary]>("comparison:progress"),
  },
  folderSize: {
    /**
     * Total apparent bytes under a folder. Resolves null when the request was
     * cancelled before it started; cached results come back immediately.
     */
    get: call<[target: SizeTarget, path: string], number | null>("folderSize:get", 2),
    /** Drop a request that hasn't started yet (row scrolled out of view). */
    cancel: call<[target: SizeTarget, path: string], void>("folderSize:cancel", 2),
    /** Forget cached totals for a folder and everything under it. */
    invalidate: call<[target: SizeTarget, path: string], void>("folderSize:invalidate", 2),
  },
  prefs: {
    get: call<[], Preferences>("prefs:get", 0),
    /** Merges a patch; resolves with the full new set. */
    set: call<[patch: Partial<Preferences>], Preferences>("prefs:set", 1),
    /** Subscribe to changes from any window; returns unsubscribe. */
    onChange: event<[prefs: Preferences]>("prefs:changed"),
  },
  keybindings: {
    get: call<[], KeybindingsState>("keybindings:get", 0),
    /** Persist one command's shortcut, or null to unassign it; rejects with EKEYBINDING when invalid. */
    set: call<[id: CommandId, key: string | null], void>("keybindings:set", 2),
    /** Delete one command's overrides, restoring its defaults. */
    reset: call<[id: CommandId], void>("keybindings:reset", 1),
    /** Delete every override. */
    resetAll: call<[], void>("keybindings:resetAll", 0),
    /** Create keybindings.json when missing, then open it. */
    open: call<[], void>("keybindings:open", 0),
    /** While true, menu accelerators for the customizable menu items are suspended. */
    setRecording: call<[active: boolean], void>("keybindings:recording", 1),
    /** Subscribe to effective-binding changes; returns unsubscribe. */
    onChange: event<[state: KeybindingsState]>("keybindings:changed"),
  },
  window: {
    /** Main window only: Disconnect from Server (⌘W or the File menu). */
    onCloseRequest: event<[payload: CloseRequestPayload]>("window:closeRequest"),
    /** Confirm closing the window; payload has live counts and a request id. */
    onConfirmCloseRequest: event<[request: ClosePromptRequest]>("window:confirmCloseRequest"),
    /** The prompt was displayed, so main need not fall back to a native dialog. */
    acknowledgePrompt: call<[requestId: string], void>("window:acknowledgePrompt", 1),
    /** The user dismissed the prompt. */
    cancelPrompt: call<[requestId: string], void>("window:cancelPrompt", 1),
    /** The user confirmed closing the window. */
    confirmClose: call<[requestId: string], void>("window:confirmClose", 1),
    /** Confirm quitting Crane; payload has live counts and a request id. */
    onConfirmQuitRequest: event<[request: ClosePromptRequest]>("window:confirmQuitRequest"),
    /** The user confirmed quitting. */
    confirmQuit: call<[requestId: string], void>("window:confirmQuit", 1),
    /** Close the window through its guard. */
    close: call<[], void>("window:close", 0),
    /** Fixed ⌘W was pressed; ignore it while a modal is open. */
    onCloseWindowRequest: event<[]>("window:closeWindowRequest"),
    /** Open the Settings modal. */
    onSettingsOpen: event<[]>("settings:openRequest"),
    /** Current key-focus state, for the first paint. */
    isFocused: call<[], boolean>("window:isFocused", 0),
    /** Subscribe to key-focus changes; returns unsubscribe. */
    onFocusChange: event<[focused: boolean]>("window:focusChanged"),
  },
  appearance: {
    /** Current macOS accent colour as RRGGBBAA. */
    accentColor: call<[], string>("appearance:getAccentColor", 0),
    /** Subscribe to accent changes; returns unsubscribe. */
    onAccentColorChange: event<[color: string]>("appearance:accentColor"),
  },
  ui: {
    /** Native context menu; resolves with the clicked item id, or null. */
    contextMenu: call<[items: ContextMenuItem[]], string | null>("ui:contextMenu", 1),
    /** Native open-file dialog; resolves with a path or null. */
    pickFile: call<[title: string], string | null>("ui:pickFile", 1),
    /** Keep the File menu's Open New Local Pane item and ⌘W label in sync. */
    setMenuState: send<[state: { canOpenLocalPane: boolean; closeLocalPane: boolean }]>("ui:setMenuState", 1),
  },
  pane: {
    /** File → Open New Local Pane was chosen. */
    onOpenLocalRequest: event<[]>("pane:openLocalRequest"),
  },
} satisfies Record<string, Record<string, IpcDefinition>>;

/** The contextBridge surface exposed as window.crane. */
export interface CraneApi extends IpcApi<typeof ipcContract> {
  transfer: IpcApi<typeof ipcContract>["transfer"] & {
    /** Absolute path of a Finder-dragged file, or "" when it has none. Answered in the preload, without IPC. */
    pathForFile(file: File): string;
  };
}
