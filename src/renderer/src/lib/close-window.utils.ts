import type { ClosePromptCounts } from "@shared/ipc/ipc-api.types";

export type ClosePromptMode = "close" | "quit";

export type CloseTarget = { kind: "disconnect"; paneId: "left" | "right" } | { kind: "close" } | { kind: "none" };

interface CloseTargetPane {
  backend: { kind: string };
}

/**
 * Decide what ⌘W / File → Disconnect from Server should do. The menu owns the
 * shortcut, so a mouse click never closes the window; only the real
 * accelerator falls back to closing when no server is connected.
 */
export function closeTarget(input: {
  panes: Record<"left" | "right", CloseTargetPane>;
  active: "left" | "right";
  modalOpen: boolean;
  viaShortcut: boolean;
}): CloseTarget {
  if (input.modalOpen) return { kind: "none" };

  const isRemote = (paneId: "left" | "right"): boolean => input.panes[paneId].backend.kind === "sftp";
  if (isRemote(input.active)) return { kind: "disconnect", paneId: input.active };

  const other = input.active === "left" ? "right" : "left";
  if (isRemote(other)) return { kind: "disconnect", paneId: other };

  return input.viaShortcut ? { kind: "close" } : { kind: "none" };
}

export interface ClosePromptCopy {
  title: string;
  body: string;
  confirm: string;
  destructive: boolean;
}

function transferClause(count: number): string {
  return count === 1 ? "1 transfer is in progress" : `${count} transfers are in progress`;
}

function serverClause(count: number): string {
  return count === 1 ? "you’re connected to 1 server" : `you’re connected to ${count} servers`;
}

/** Copy for the close/quit confirmation. Pure so every count and mode is testable. */
export function closePromptCopy(input: ClosePromptCounts & { mode: ClosePromptMode }): ClosePromptCopy {
  const { remote, transfers, mode } = input;
  const action = mode === "quit" ? "Quitting Crane" : "Closing the window";
  let body: string;

  if (remote > 0 && transfers > 0) {
    const transferVerb = transfers === 1 ? "cancels the transfer" : "cancels the transfers";
    body = `${transferClause(transfers)} and ${serverClause(remote)}. ${action} ${transferVerb} and disconnects.`;
  } else if (remote > 0) {
    body = `You’re connected to ${remote} ${remote === 1 ? "server" : "servers"}. ${action} disconnects ${
      remote === 1 ? "it" : "them"
    }.`;
  } else {
    body =
      transfers === 1
        ? `1 transfer is in progress. ${action} cancels it and removes its partial files.`
        : `${transfers} transfers are in progress. ${action} cancels them and removes their partial files.`;
  }

  return {
    title: mode === "quit" ? "Quit Crane?" : "Close the window?",
    body,
    confirm: mode === "quit" ? "Quit" : "Close",
    destructive: transfers > 0,
  };
}
