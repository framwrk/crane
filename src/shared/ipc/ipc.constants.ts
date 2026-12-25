import { ipcContract } from "./ipc-contract";

// Event channels src/main/index.ts sends by name, read from their definitions.
// Everywhere else, pass the definition itself to handle(), broadcast() or
// sendEvent(), which check the types.

export const AppChannels = {
  updateAvailable: ipcContract.app.onUpdateAvailable.channel,
} as const;

export const PaneChannels = {
  openLocalRequest: ipcContract.pane.onOpenLocalRequest.channel,
} as const;

export const SettingsChannels = {
  openRequest: ipcContract.window.onSettingsOpen.channel,
} as const;

export const TerminalChannels = {
  toggleRequest: ipcContract.terminal.onToggleRequest.channel,
} as const;

export const WindowChannels = {
  closeRequest: ipcContract.window.onCloseRequest.channel,
  confirmCloseRequest: ipcContract.window.onConfirmCloseRequest.channel,
  confirmQuitRequest: ipcContract.window.onConfirmQuitRequest.channel,
  closeWindowRequest: ipcContract.window.onCloseWindowRequest.channel,
} as const;
