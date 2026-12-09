import { type PaneId, getState, isModalOpen, pushToast, setPaneTerminal } from "./pane.store";
import { isSsh } from "@shared/sftp/sftp.utils";

type Sink = (data: Uint8Array) => void;

const sinks = new Map<string, Sink>();

let bound = false;

export function registerTerminalSink(terminalId: string, sink: Sink): void {
  sinks.set(terminalId, sink);
}

export function unregisterTerminalSink(terminalId: string): void {
  sinks.delete(terminalId);
}

/**
 * A shell exists for live SSH (SFTP or SCP) connections and for local panes,
 * never FTP/FTPS/S3.
 */
export function canUseTerminal(paneId: PaneId): boolean {
  const backend = getState().panes[paneId].backend;
  if (backend.kind === "local") return true;
  return backend.kind === "sftp" && isSsh(backend.protocol) && !backend.s3;
}

function hostLabel(paneId: PaneId): string {
  const backend = getState().panes[paneId].backend;
  return backend.kind === "sftp" ? backend.host : "";
}

/** Return keyboard focus to the pane's file grid, once the files are rendered. */
function focusPaneFiles(paneId: PaneId): void {
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(`[data-pane="${paneId}"] [role="grid"]`)?.focus({ preventScroll: true });
  });
}

/**
 * Whether moving focus to the pane's grid would take it from somewhere the user
 * may be editing. That is only safe when focus is inside this pane's terminal
 * or nowhere (<body>), and no dialog is open: another pane's rename input, this
 * pane's path editor, and a dialog's field all blur (and may commit) otherwise.
 */
function canTakeFocus(paneId: PaneId): boolean {
  if (isModalOpen()) return false;
  const active = document.activeElement;
  if (!active || active === document.body) return true;
  return !!active.closest(`[data-pane="${paneId}"] [data-terminal-id]`);
}

/**
 * Swap a pane between its file browser and its shell. Hiding the terminal
 * leaves the shell running; only a pane without a shell dials a new one.
 */
export function toggleTerminal(paneId: PaneId): void {
  if (isModalOpen() || !canUseTerminal(paneId)) return;
  const pane = getState().panes[paneId];
  const backend = pane.backend;
  if (backend.kind !== "sftp" && backend.kind !== "local") return;

  if (pane.view === "terminal") {
    setPaneTerminal(paneId, { view: "files" });
    focusPaneFiles(paneId);
    return;
  }
  if (pane.terminalId) {
    setPaneTerminal(paneId, { view: "terminal" });
    return;
  }
  // A local shell needs no dialling; an SSH shell needs its session up.
  if (backend.kind === "sftp" && backend.status !== "connected") return;
  setPaneTerminal(paneId, { view: "terminal", terminalId: crypto.randomUUID() });
}

/** Dial the pane's shell; TerminalView owns the xterm that consumes it. */
export async function openTerminal(paneId: PaneId, terminalId: string, cols: number, rows: number): Promise<void> {
  const backend = getState().panes[paneId].backend;
  const local = backend.kind === "local";
  try {
    if (backend.kind === "sftp") {
      await window.crane.terminal.open(terminalId, backend.sessionId, cols, rows);
    } else if (backend.kind === "local") {
      await window.crane.terminal.openLocal(terminalId, getState().panes[paneId].cwd, cols, rows);
    } else {
      return;
    }
  } catch (err) {
    if (getState().panes[paneId].terminalId === terminalId) {
      setPaneTerminal(paneId, { view: "files", terminalId: null });
      if (canTakeFocus(paneId)) focusPaneFiles(paneId);
    }
    const message = (err as Error).message;
    if (local) pushToast(`Couldn’t open a terminal: ${message}`);
    else if (backend.kind === "sftp") pushToast(`Couldn’t open a terminal on ${backend.host}: ${message}`);
  }
}

function paneWithTerminal(terminalId: string): PaneId | null {
  for (const id of ["left", "right"] as const) {
    if (getState().panes[id].terminalId === terminalId) return id;
  }
  return null;
}

/** Bind main-process terminal events once, at app startup. */
export function initTerminalEvents(): void {
  if (bound) return;
  bound = true;

  window.crane.terminal.onData((event) => {
    sinks.get(event.terminalId)?.(event.data);
  });

  window.crane.terminal.onExit((event) => {
    const paneId = paneWithTerminal(event.terminalId);
    if (!paneId) return;
    const host = hostLabel(paneId);
    const pane = getState().panes[paneId];
    const local = pane.backend.kind === "local";
    // A shell can end while the pane shows files, or while the user is in the
    // other pane (a rename input, the path editor, a dialog). Moving focus then
    // would blur that editor and commit a half-typed name, so take focus back
    // only when this terminal was the visible view and focus was in it (or
    // nowhere, on <body>).
    const wasShown = pane.view === "terminal";
    setPaneTerminal(paneId, { view: "files", terminalId: null });
    if (wasShown && canTakeFocus(paneId)) focusPaneFiles(paneId);
    if (event.reason === "exit") {
      pushToast(local ? "Terminal session ended" : `Terminal session on ${host} ended`, "info");
    } else {
      pushToast(local ? `Terminal closed: ${event.message}` : `Terminal on ${host} disconnected: ${event.message}`);
    }
  });

  window.crane.terminal.onToggleRequest(() => {
    if (!isModalOpen()) toggleTerminal(getState().active);
  });
}
