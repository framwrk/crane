import {
  AgentChannels,
  AppChannels,
  AppearanceChannels,
  BookmarkChannels,
  ComparisonChannels,
  EditChannels,
  FavoriteChannels,
  FolderSizeChannels,
  FsChannels,
  HostKeyChannels,
  KeybindingChannels,
  PaneChannels,
  PrefChannels,
  SettingsChannels,
  SftpChannels,
  TerminalChannels,
  TransferChannels,
  TransferRecoveryChannels,
  UiChannels,
  WindowChannels,
} from "@shared/ipc/ipc.constants";
import type { AgentPrompt, AgentPromptAnswer, AgentSetup, AgentStatus, PaneReport } from "@shared/agent/agent.types";
import type { Bookmark, BookmarkAddResult, BookmarkInput } from "@shared/bookmark/bookmark.types";
import type { ClosePromptRequest, CloseRequestPayload, CraneApi, LocalDropIdentity } from "@shared/ipc/ipc-api.types";
import type { CommandId, KeybindingsState } from "@shared/keybindings/keybinding.types";
import type {
  ComparisonExecuteRequest,
  ComparisonExecuteResult,
  ComparisonPage,
  ComparisonRequest,
  ComparisonStartResult,
  ComparisonSummary,
} from "@shared/comparison/comparison.types";
import type { ConflictAction, ConflictPrompt, TransferJobSnapshot, TransferRequest } from "@shared/transfer/transfer.types";
import type { ConnectProfile, ConnectResult, HostKeyPrompt, SessionStatusEvent } from "@shared/sftp/sftp.types";
import type { ContextMenuItem, IpcResult } from "@shared/ipc/ipc.types";
import type { DirListing, KnownFolders, PreviewData, SizeTarget, VolumeInfo } from "@shared/fs/fs.types";
import type { EditEventPayload, RecoveredEditsNotice } from "@shared/edit/edit.types";
import type { Favorite, FavoriteInput, FavoriteSecret } from "@shared/favorite/favorite.types";
import type {
  InterruptedTransfer,
  RecoveryCleanupResult,
  RecoveryDecision,
  RecoveryResumeResult,
  RecoveryReviewResult,
  RecoverySecrets,
} from "@shared/transfer/transfer-recovery.types";
import type { TerminalDataEvent, TerminalExitEvent } from "@shared/terminal/terminal.types";
import type { UpdateDownloadState, UpdateInfo } from "@shared/update/update.types";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { AppInfo } from "@shared/app/app.types";
import type { Preferences } from "@shared/prefs/prefs.types";
import type { WhatsNewPending } from "@shared/changelog/changelog.types";

/** Error surfaced to the renderer with a stable machine-readable code. */
export class CraneError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CraneError";
    this.code = code;
  }
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => cb(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, ...args)) as IpcResult<T>;
  if (!result.ok) {
    throw new CraneError(result.error.code, result.error.message);
  }
  return result.value;
}

/**
 * Pass the IPC envelope through untouched. contextBridge rebuilds rejected
 * Errors from their message, so update errors must not rely on a thrown
 * custom Error carrying a code.
 */
function invokeResult<T>(channel: string, ...args: unknown[]): Promise<IpcResult<T>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<T>>;
}

const crane: CraneApi = {
  fs: {
    list: (dirPath: string): Promise<DirListing> => invoke(FsChannels.list, dirPath),
    homeDir: (): Promise<string> => invoke(FsChannels.homeDir),
    knownFolders: (): Promise<KnownFolders> => invoke(FsChannels.knownFolders),
    volumes: (): Promise<VolumeInfo[]> => invoke(FsChannels.volumes),
    eject: (p: string): Promise<void> => invoke(FsChannels.eject, p),
    mkdirUnique: (parentDir: string): Promise<string> => invoke(FsChannels.mkdirUnique, parentDir),
    rename: (from: string, to: string): Promise<void> => invoke(FsChannels.rename, from, to),
    trash: (paths: string[]): Promise<void> => invoke(FsChannels.trash, paths),
    move: (sources: string[], destDir: string): Promise<string[]> => invoke(FsChannels.move, sources, destDir),
    reveal: (p: string): Promise<void> => invoke(FsChannels.reveal, p),
    open: (p: string): Promise<void> => invoke(FsChannels.open, p),
    readPreview: (p: string, maxBytes: number): Promise<PreviewData> => invoke(FsChannels.readPreview, p, maxBytes),
    watch: (owner: "left" | "right", path: string | null): Promise<boolean> => invoke(FsChannels.watch, owner, path),
    onChanged: (cb: (e: { path: string; closed?: boolean }) => void): (() => void) => subscribe(FsChannels.changed, cb),
  },
  sftp: {
    connect: (profile: ConnectProfile, attemptId?: string): Promise<ConnectResult> =>
      invoke(SftpChannels.connect, profile, attemptId),
    cancelConnect: (attemptId: string): Promise<void> => invoke(SftpChannels.cancelConnect, attemptId),
    disconnect: (sessionId: string): Promise<void> => invoke(SftpChannels.disconnect, sessionId),
    reconnect: (sessionId: string): Promise<void> => invoke(SftpChannels.reconnect, sessionId),
    list: (sessionId: string, dirPath: string): Promise<DirListing> => invoke(SftpChannels.list, sessionId, dirPath),
    mkdirUnique: (sessionId: string, dirPath: string): Promise<string> => invoke(SftpChannels.mkdirUnique, sessionId, dirPath),
    rename: (sessionId: string, from: string, to: string): Promise<void> => invoke(SftpChannels.rename, sessionId, from, to),
    remove: (sessionId: string, paths: string[]): Promise<void> => invoke(SftpChannels.remove, sessionId, paths),
    chmod: (sessionId: string, p: string, mode: number): Promise<void> => invoke(SftpChannels.chmod, sessionId, p, mode),
    readPreview: (sessionId: string, p: string, maxBytes: number): Promise<PreviewData> =>
      invoke(SftpChannels.readPreview, sessionId, p, maxBytes),
    onStatus: (cb: (event: SessionStatusEvent) => void): (() => void) => subscribe(SftpChannels.status, cb),
  },
  edit: {
    open: (sessionId: string, remotePath: string): Promise<string> => invoke(EditChannels.open, sessionId, remotePath),
    onEvent: (cb: (event: EditEventPayload) => void): (() => void) => subscribe(EditChannels.event, cb),
    recoveredNotice: (): Promise<RecoveredEditsNotice | null> => invoke(EditChannels.recoveredNotice),
    onRecoveredNotice: (cb: (notice: RecoveredEditsNotice | null) => void): (() => void) =>
      subscribe(EditChannels.recoveredNoticeChanged, cb),
    revealRecovered: (): Promise<void> => invoke(EditChannels.revealRecovered),
    dismissRecovered: (ids: string[]): Promise<void> => invoke(EditChannels.dismissRecovered, ids),
  },
  terminal: {
    open: (terminalId: string, sessionId: string, cols: number, rows: number): Promise<void> =>
      invoke(TerminalChannels.open, terminalId, sessionId, cols, rows),
    openLocal: (terminalId: string, cwd: string, cols: number, rows: number): Promise<void> =>
      invoke(TerminalChannels.openLocal, terminalId, cwd, cols, rows),
    write: (terminalId: string, data: string): void => {
      ipcRenderer.send(TerminalChannels.write, terminalId, data);
    },
    resize: (terminalId: string, cols: number, rows: number): void => {
      ipcRenderer.send(TerminalChannels.resize, terminalId, cols, rows);
    },
    close: (terminalId: string): Promise<void> => invoke(TerminalChannels.close, terminalId),
    onData: (cb: (event: TerminalDataEvent) => void): (() => void) => subscribe(TerminalChannels.data, cb),
    onExit: (cb: (event: TerminalExitEvent) => void): (() => void) => subscribe(TerminalChannels.exit, cb),
    onToggleRequest: (cb: () => void): (() => void) => subscribe(TerminalChannels.toggleRequest, cb),
  },
  transfer: {
    enqueue: (request: TransferRequest): Promise<string> => invoke(TransferChannels.enqueue, request),
    pause: (id: string): Promise<void> => invoke(TransferChannels.pause, id),
    resume: (id: string): Promise<void> => invoke(TransferChannels.resume, id),
    cancel: (id: string): Promise<void> => invoke(TransferChannels.cancel, id),
    pauseItem: (id: string, name: string): Promise<void> => invoke(TransferChannels.pauseItem, id, name),
    resumeItem: (id: string, name: string): Promise<void> => invoke(TransferChannels.resumeItem, id, name),
    cancelItem: (id: string, name: string): Promise<void> => invoke(TransferChannels.cancelItem, id, name),
    retry: (id: string): Promise<void> => invoke(TransferChannels.retry, id),
    remove: (id: string): Promise<void> => invoke(TransferChannels.remove, id),
    resolveConflict: (id: string, action: ConflictAction, applyToAll: boolean): Promise<void> =>
      invoke(TransferChannels.resolveConflict, id, action, applyToAll),
    snapshots: (): Promise<TransferJobSnapshot[]> => invoke(TransferChannels.snapshots),
    localDropIdentity: (paths: string[], destDir: string): Promise<LocalDropIdentity> =>
      invoke(TransferChannels.localDropIdentity, paths, destDir),
    onUpdate: (cb: (snapshot: TransferJobSnapshot) => void): (() => void) => subscribe(TransferChannels.update, cb),
    onConflict: (cb: (prompt: ConflictPrompt) => void): (() => void) => subscribe(TransferChannels.conflict, cb),
    pathForFile: (file: File): string => webUtils.getPathForFile(file),
  },
  favorites: {
    list: (): Promise<Favorite[]> => invoke(FavoriteChannels.list),
    save: (input: FavoriteInput, secret?: FavoriteSecret | null): Promise<Favorite> =>
      invoke(FavoriteChannels.save, input, secret),
    remove: (id: string): Promise<void> => invoke(FavoriteChannels.remove, id),
    reorder: (ids: string[]): Promise<void> => invoke(FavoriteChannels.reorder, ids),
    connect: (id: string, attemptId?: string): Promise<ConnectResult & { favorite: Favorite }> =>
      invoke(FavoriteChannels.connect, id, attemptId),
    test: (profile: ConnectProfile): Promise<void> => invoke(FavoriteChannels.test, profile),
    saveSession: (sessionId: string, localPath?: string): Promise<{ favorite: Favorite; created: boolean }> =>
      invoke(FavoriteChannels.saveSession, sessionId, localPath),
  },
  transferRecovery: {
    list: (): Promise<InterruptedTransfer[]> => invoke(TransferRecoveryChannels.list),
    review: (id: string, secrets?: RecoverySecrets): Promise<RecoveryReviewResult> =>
      invoke(TransferRecoveryChannels.review, id, secrets),
    cancelReview: (id: string): Promise<void> => invoke(TransferRecoveryChannels.cancelReview, id),
    resume: (id: string, decisions: Record<string, RecoveryDecision>): Promise<RecoveryResumeResult> =>
      invoke(TransferRecoveryChannels.resume, id, decisions),
    discard: (id: string, secrets?: RecoverySecrets): Promise<RecoveryCleanupResult> =>
      invoke(TransferRecoveryChannels.discard, id, secrets),
    retryCleanup: (id: string, secrets?: RecoverySecrets): Promise<RecoveryCleanupResult> =>
      invoke(TransferRecoveryChannels.retryCleanup, id, secrets),
    forget: (id: string): Promise<void> => invoke(TransferRecoveryChannels.forget, id),
  },
  bookmarks: {
    list: (): Promise<Bookmark[]> => invoke(BookmarkChannels.list),
    add: (input: BookmarkInput): Promise<BookmarkAddResult> => invoke(BookmarkChannels.add, input),
    rename: (id: string, label: string): Promise<Bookmark> => invoke(BookmarkChannels.rename, id, label),
    remove: (id: string): Promise<void> => invoke(BookmarkChannels.remove, id),
    reorder: (ids: string[]): Promise<void> => invoke(BookmarkChannels.reorder, ids),
    reassign: (id: string, favoriteId: string): Promise<Bookmark> => invoke(BookmarkChannels.reassign, id, favoriteId),
  },
  agent: {
    status: (): Promise<AgentStatus> => invoke(AgentChannels.status),
    setup: (): Promise<AgentSetup> => invoke(AgentChannels.setup),
    prompts: (): Promise<AgentPrompt[]> => invoke(AgentChannels.prompts),
    respond: (requestId: string, answer: AgentPromptAnswer): Promise<void> => invoke(AgentChannels.respond, requestId, answer),
    disconnect: (agentId: string): Promise<void> => invoke(AgentChannels.disconnect, agentId),
    reportPanes: (reports: PaneReport[]): Promise<void> => invoke(AgentChannels.reportPanes, reports),
    onChange: (cb: (status: AgentStatus) => void): (() => void) => subscribe(AgentChannels.changed, cb),
    onPrompt: (cb: (prompt: AgentPrompt) => void): (() => void) => subscribe(AgentChannels.prompt, cb),
    onPromptClosed: (cb: (requestId: string) => void): (() => void) => subscribe(AgentChannels.promptClosed, cb),
    onLibraryChanged: (cb: () => void): (() => void) => subscribe(AgentChannels.libraryChanged, cb),
  },
  hostKeys: {
    onVerify: (cb: (prompt: HostKeyPrompt) => void): (() => void) => subscribe(HostKeyChannels.verify, cb),
    respond: (requestId: string, trust: boolean): Promise<void> => invoke(HostKeyChannels.respond, requestId, trust),
  },
  app: {
    info: (): Promise<AppInfo> => invoke(AppChannels.info),
    checkForUpdate: (): Promise<UpdateInfo | null> => invoke(AppChannels.checkForUpdate),
    downloadUpdate: (info: UpdateInfo): Promise<IpcResult<string>> => invokeResult(AppChannels.downloadUpdate, info),
    installUpdate: (version: string): Promise<IpcResult<void>> => invokeResult(AppChannels.installUpdate, version),
    openExternal: (url: string): Promise<void> => invoke(AppChannels.openExternal, url),
    revealLog: (): Promise<void> => invoke(AppChannels.revealLog),
    databasePath: (): Promise<string> => invoke(AppChannels.databasePath),
    whatsNewPending: (): Promise<WhatsNewPending | null> => invoke(AppChannels.whatsNewPending),
    whatsNewSeen: (): Promise<void> => invoke(AppChannels.whatsNewSeen),
    onUpdateAvailable: (cb: (info: UpdateInfo) => void): (() => void) => subscribe(AppChannels.updateAvailable, cb),
    onUpdateDownloadState: (cb: (state: UpdateDownloadState) => void): (() => void) =>
      subscribe(AppChannels.updateDownloadState, cb),
  },
  comparison: {
    start: (request: ComparisonRequest): Promise<ComparisonStartResult> => invoke(ComparisonChannels.start, request),
    cancel: (comparisonId: string): Promise<ComparisonSummary> => invoke(ComparisonChannels.cancel, comparisonId),
    summary: (comparisonId: string): Promise<ComparisonSummary> => invoke(ComparisonChannels.summary, comparisonId),
    page: (comparisonId: string, offset: number, limit: number): Promise<ComparisonPage> =>
      invoke(ComparisonChannels.page, comparisonId, offset, limit),
    release: (comparisonId: string): Promise<void> => invoke(ComparisonChannels.release, comparisonId),
    execute: (request: ComparisonExecuteRequest): Promise<ComparisonExecuteResult> =>
      invoke(ComparisonChannels.execute, request),
    onProgress: (cb: (summary: ComparisonSummary) => void): (() => void) => subscribe(ComparisonChannels.progress, cb),
  },
  folderSize: {
    get: (target: SizeTarget, path: string): Promise<number | null> => invoke(FolderSizeChannels.get, target, path),
    cancel: (target: SizeTarget, path: string): Promise<void> => invoke(FolderSizeChannels.cancel, target, path),
    invalidate: (target: SizeTarget, path: string): Promise<void> => invoke(FolderSizeChannels.invalidate, target, path),
  },
  prefs: {
    get: (): Promise<Preferences> => invoke(PrefChannels.get),
    set: (patch: Partial<Preferences>): Promise<Preferences> => invoke(PrefChannels.set, patch),
    onChange: (cb: (prefs: Preferences) => void): (() => void) => subscribe(PrefChannels.changed, cb),
  },
  keybindings: {
    get: (): Promise<KeybindingsState> => invoke(KeybindingChannels.get),
    set: (id: CommandId, key: string | null): Promise<void> => invoke(KeybindingChannels.set, id, key),
    reset: (id: CommandId): Promise<void> => invoke(KeybindingChannels.reset, id),
    resetAll: (): Promise<void> => invoke(KeybindingChannels.resetAll),
    open: (): Promise<void> => invoke(KeybindingChannels.open),
    setRecording: (active: boolean): Promise<void> => invoke(KeybindingChannels.recording, active),
    onChange: (cb: (state: KeybindingsState) => void): (() => void) => subscribe(KeybindingChannels.changed, cb),
  },
  window: {
    onCloseRequest: (cb: (payload: CloseRequestPayload) => void): (() => void) => subscribe(WindowChannels.closeRequest, cb),
    onConfirmCloseRequest: (cb: (request: ClosePromptRequest) => void): (() => void) =>
      subscribe(WindowChannels.confirmCloseRequest, cb),
    acknowledgePrompt: (requestId: string): Promise<void> => invoke(WindowChannels.acknowledgePrompt, requestId),
    cancelPrompt: (requestId: string): Promise<void> => invoke(WindowChannels.cancelPrompt, requestId),
    confirmClose: (requestId: string): Promise<void> => invoke(WindowChannels.confirmClose, requestId),
    onConfirmQuitRequest: (cb: (request: ClosePromptRequest) => void): (() => void) =>
      subscribe(WindowChannels.confirmQuitRequest, cb),
    confirmQuit: (requestId: string): Promise<void> => invoke(WindowChannels.confirmQuit, requestId),
    onCloseWindowRequest: (cb: () => void): (() => void) => subscribe(WindowChannels.closeWindowRequest, cb),
    close: (): Promise<void> => invoke(WindowChannels.close),
    onSettingsOpen: (cb: () => void): (() => void) => subscribe(SettingsChannels.openRequest, cb),
    isFocused: (): Promise<boolean> => invoke(WindowChannels.isFocused),
    onFocusChange: (cb: (focused: boolean) => void): (() => void) => subscribe(WindowChannels.focusChanged, cb),
  },
  appearance: {
    accentColor: (): Promise<string> => invoke(AppearanceChannels.getAccentColor),
    onAccentColorChange: (cb: (color: string) => void): (() => void) => subscribe(AppearanceChannels.accentColor, cb),
  },
  ui: {
    contextMenu: (items: ContextMenuItem[]): Promise<string | null> => invoke(UiChannels.contextMenu, items),
    pickFile: (title: string): Promise<string | null> => invoke(UiChannels.pickFile, title),
    setMenuState: (state: { canOpenLocalPane: boolean; closeLocalPane: boolean }): void =>
      ipcRenderer.send(UiChannels.setMenuState, state),
  },
  pane: {
    onOpenLocalRequest: (cb: () => void): (() => void) => subscribe(PaneChannels.openLocalRequest, cb),
  },
};

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld("crane", crane);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-expect-error tsc skips index.d.ts beside index.ts here; only tsconfig.web.json loads it.
  window.crane = crane;
}
