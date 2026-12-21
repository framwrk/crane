export const FsChannels = {
  list: "fs:list",
  homeDir: "fs:homeDir",
  knownFolders: "fs:knownFolders",
  volumes: "fs:volumes",
  eject: "fs:eject",
  mkdirUnique: "fs:mkdirUnique",
  readPreview: "fs:readPreview",
  rename: "fs:rename",
  trash: "fs:trash",
  move: "fs:move",
  reveal: "fs:reveal",
  open: "fs:open",
  watch: "fs:watch",
  changed: "fs:changed",
} as const;

export const FolderSizeChannels = {
  get: "folderSize:get",
  cancel: "folderSize:cancel",
  invalidate: "folderSize:invalidate",
} as const;

export const UiChannels = {
  contextMenu: "ui:contextMenu",
  pickFile: "ui:pickFile",
  /** renderer → main: menu availability and the dynamic ⌘W label. */
  setMenuState: "ui:setMenuState",
} as const;

export const PaneChannels = {
  /** main → renderer: File → Open New Local Pane (or its accelerator). */
  openLocalRequest: "pane:openLocalRequest",
} as const;

export const SftpChannels = {
  connect: "sftp:connect",
  cancelConnect: "sftp:cancelConnect",
  disconnect: "sftp:disconnect",
  reconnect: "sftp:reconnect",
  list: "sftp:list",
  mkdirUnique: "sftp:mkdirUnique",
  rename: "sftp:rename",
  remove: "sftp:remove",
  chmod: "sftp:chmod",
  readPreview: "sftp:readPreview",
  /** main → renderer session status events. */
  status: "sftp:status",
} as const;

export const AppChannels = {
  checkForUpdate: "app:checkForUpdate",
  downloadUpdate: "app:downloadUpdate",
  installUpdate: "app:installUpdate",
  openExternal: "app:openExternal",
  info: "app:info",
  revealLog: "app:revealLog",
  databasePath: "app:databasePath",
  whatsNewPending: "app:whatsNewPending",
  whatsNewSeen: "app:whatsNewSeen",
  /** main → renderer: a newer release exists. */
  updateAvailable: "app:updateAvailable",
  /** main → renderer: progress of the in-app DMG download. */
  updateDownloadState: "app:updateDownloadState",
} as const;

export const PrefChannels = {
  get: "prefs:get",
  set: "prefs:set",
  /** main → renderer: preferences changed, broadcast to every window. */
  changed: "prefs:changed",
} as const;

export const KeybindingChannels = {
  get: "keybindings:get",
  set: "keybindings:set",
  reset: "keybindings:reset",
  resetAll: "keybindings:resetAll",
  open: "keybindings:open",
  /** main → renderer: a recorder is active, so menu accelerators are suppressed. */
  recording: "keybindings:recording",
  /** main → renderer: the effective bindings changed (UI or external edit). */
  changed: "keybindings:changed",
} as const;

export const WindowChannels = {
  /** main → renderer: Disconnect from Server; the renderer disconnects a remote pane or closes via the guard. */
  closeRequest: "window:closeRequest",
  /** main → renderer: the window close guard needs confirmation. */
  confirmCloseRequest: "window:confirmCloseRequest",
  /** renderer → main: the renderer displayed the prompt; the native fallback is not needed. */
  acknowledgePrompt: "window:acknowledgePrompt",
  /** renderer → main: the user dismissed the prompt without a decision. */
  cancelPrompt: "window:cancelPrompt",
  /** renderer → main: the user confirmed closing the window. */
  confirmClose: "window:confirmClose",
  /** main → renderer: ⌘Q needs confirmation because work is active. */
  confirmQuitRequest: "window:confirmQuitRequest",
  /** renderer → main: the user confirmed quitting. */
  confirmQuit: "window:confirmQuit",
  /** renderer → main: close the main window through its guard. */
  close: "window:close",
  /** main → renderer: fixed ⌘W was pressed; a modal may ignore it. */
  closeWindowRequest: "window:closeWindowRequest",
  /** main → renderer: the window gained or lost key focus. */
  focusChanged: "window:focusChanged",
  /** renderer → main: current key-focus state, for the first paint. */
  isFocused: "window:isFocused",
} as const;

export const AppearanceChannels = {
  /** main → renderer: the macOS accent colour changed. */
  accentColor: "appearance:accentColor",
  /** renderer → main: current macOS accent colour (RRGGBBAA). */
  getAccentColor: "appearance:getAccentColor",
} as const;

export const SettingsChannels = {
  /** main → renderer: open the Settings modal. */
  openRequest: "settings:openRequest",
} as const;

export const EditChannels = {
  open: "edit:open",
  /** main → renderer re-upload notifications. */
  event: "edit:event",
  /** renderer → main: unseen edited files from an interrupted close. */
  recoveredNotice: "edit:recoveredNotice",
  /** main → renderer: edited files were added. */
  recoveredNoticeChanged: "edit:recoveredNoticeChanged",
  revealRecovered: "edit:revealRecovered",
  dismissRecovered: "edit:dismissRecovered",
} as const;

export const TerminalChannels = {
  open: "terminal:open",
  /** A local pane's shell; output arrives on the same data/exit channels. */
  openLocal: "terminal:openLocal",
  write: "terminal:write",
  resize: "terminal:resize",
  close: "terminal:close",
  /** main → renderer terminal output. */
  data: "terminal:data",
  /** main → renderer: the shell exited or its connection dropped. */
  exit: "terminal:exit",
  /** main → renderer: File → Toggle Terminal toggles the active pane. */
  toggleRequest: "terminal:toggleRequest",
} as const;

export const FavoriteChannels = {
  list: "favorites:list",
  save: "favorites:save",
  remove: "favorites:remove",
  reorder: "favorites:reorder",
  /** Connect using the stored secret; the secret never crosses to the renderer. */
  connect: "favorites:connect",
  /** Dial the profile once and disconnect, to validate it before saving. */
  test: "favorites:test",
  /** Save a live session; main reads the secret from the session, never from the renderer. */
  saveSession: "favorites:saveSession",
} as const;

export const BookmarkChannels = {
  list: "bookmarks:list",
  add: "bookmarks:add",
  rename: "bookmarks:rename",
  remove: "bookmarks:remove",
  reorder: "bookmarks:reorder",
  /** Point a remote bookmark at a favorite and refresh its identity snapshot. */
  reassign: "bookmarks:reassign",
} as const;

export const TransferChannels = {
  enqueue: "transfer:enqueue",
  pause: "transfer:pause",
  resume: "transfer:resume",
  cancel: "transfer:cancel",
  pauseItem: "transfer:pauseItem",
  resumeItem: "transfer:resumeItem",
  cancelItem: "transfer:cancelItem",
  retry: "transfer:retry",
  remove: "transfer:remove",
  resolveConflict: "transfer:resolveConflict",
  snapshots: "transfer:snapshots",
  localDropIdentity: "transfer:localDropIdentity",
  /** main → renderer job snapshots. */
  update: "transfer:update",
  /** main → renderer conflict prompts. */
  conflict: "transfer:conflict",
} as const;

/** Jobs an earlier run left unfinished; listing reads only the local database. */
export const TransferRecoveryChannels = {
  list: "transferRecovery:list",
  review: "transferRecovery:review",
  cancelReview: "transferRecovery:cancelReview",
  resume: "transferRecovery:resume",
  discard: "transferRecovery:discard",
  retryCleanup: "transferRecovery:retryCleanup",
  forget: "transferRecovery:forget",
} as const;

export const ComparisonChannels = {
  start: "comparison:start",
  cancel: "comparison:cancel",
  summary: "comparison:summary",
  page: "comparison:page",
  release: "comparison:release",
  execute: "comparison:execute",
  /** main → renderer: throttled scan progress and each final status. */
  progress: "comparison:progress",
} as const;

export const AgentChannels = {
  status: "agent:status",
  setup: "agent:setup",
  /** main → renderer: Agent access status changed. */
  changed: "agent:changed",
  /** main → renderer: an agent needs the user's answer. */
  prompt: "agent:prompt",
  /** main → renderer: a prompt was answered elsewhere or timed out. */
  promptClosed: "agent:prompt-closed",
  /** Prompts still waiting, for a window that loaded after they were sent. */
  prompts: "agent:prompts",
  respond: "agent:respond",
  /** main → renderer: an agent changed favorites or bookmarks. */
  libraryChanged: "agent:library-changed",
  disconnect: "agent:disconnect",
  reportPanes: "agent:report-panes",
} as const;

export const HostKeyChannels = {
  /** main → renderer verification prompts. */
  verify: "hostkeys:verify",
  respond: "hostkeys:respond",
} as const;
