import type { ClosePromptCounts } from "@shared/ipc/ipc-api.types";

export type ClosePromptMode = "close" | "quit";

export type CloseTarget = { kind: "disconnect"; paneId: "left" | "right" } | { kind: "close" } | { kind: "none" };

interface CloseTargetPane {
  backend: { kind: string };
}

/**
 * Decide what ⌘W / File → Disconnect from Server should do. The menu owns the
 * shortcut, so a mouse click never closes the window; only a real ⌘W
 * accelerator falls back to closing when no server is connected.
 */
export function closeTarget(input: {
  panes: Record<"left" | "right", CloseTargetPane>;
  active: "left" | "right";
  modalOpen: boolean;
  triggeredByAccelerator: boolean;
  ownsCloseKey: boolean;
}): CloseTarget {
  if (input.modalOpen) return { kind: "none" };

  const isRemote = (paneId: "left" | "right"): boolean => input.panes[paneId].backend.kind === "sftp";
  if (isRemote(input.active)) return { kind: "disconnect", paneId: input.active };

  const other = input.active === "left" ? "right" : "left";
  if (isRemote(other)) return { kind: "disconnect", paneId: other };

  // A rebound Disconnect key must not inherit the ⌘W close fallback.
  return input.triggeredByAccelerator && input.ownsCloseKey ? { kind: "close" } : { kind: "none" };
}

export interface ClosePromptCopy {
  title: string;
  body: string;
  /** A second line when edited files still need saving. */
  detail?: string;
  confirm: string;
  destructive: boolean;
}

function transferClause(count: number): string {
  return count === 1 ? "1 transfer is in progress" : `${count} transfers are in progress`;
}

function serverClause(count: number): string {
  return count === 1 ? "you’re connected to 1 server" : `you’re connected to ${count} servers`;
}

function editedClause(count: number, mode: ClosePromptMode): string {
  const action = mode === "quit" ? "Quitting Crane" : "Closing the window";
  return count === 1
    ? `1 edited file is still saving. ${action} keeps the local copy.`
    : `${count} edited files are still saving. ${action} keeps the local copies.`;
}

/** Copy for the close/quit confirmation. Pure so every count and mode is testable. */
export function closePromptCopy(input: ClosePromptCounts & { mode: ClosePromptMode }): ClosePromptCopy {
  const { remote, transfers, editedFiles, mode } = input;
  const action = mode === "quit" ? "Quitting Crane" : "Closing the window";
  const edited = editedFiles > 0 ? editedClause(editedFiles, mode) : undefined;
  let body: string;

  if (remote > 0 && transfers > 0) {
    const transferVerb = transfers === 1 ? "cancels the transfer" : "cancels the transfers";
    body = `${transferClause(transfers)} and ${serverClause(remote)}. ${action} ${transferVerb} and disconnects.`;
  } else if (remote > 0) {
    body = `You’re connected to ${remote} ${remote === 1 ? "server" : "servers"}. ${action} disconnects ${
      remote === 1 ? "it" : "them"
    }.`;
  } else if (transfers > 0) {
    body =
      transfers === 1
        ? `1 transfer is in progress. ${action} cancels it and removes its partial files.`
        : `${transfers} transfers are in progress. ${action} cancels them and removes their partial files.`;
  } else {
    body = edited ?? "";
  }

  return {
    title: mode === "quit" ? "Quit Crane?" : "Close the window?",
    body,
    ...(edited && body !== edited ? { detail: edited } : {}),
    confirm: mode === "quit" ? "Quit" : "Close",
    destructive: transfers > 0,
  };
}
