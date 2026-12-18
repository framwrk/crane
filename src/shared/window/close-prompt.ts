import type { ClosePromptCounts } from "@shared/ipc/ipc-api.types";

export type ClosePromptMode = "close" | "quit";

export interface ClosePromptCopy {
  title: string;
  body: string;
  /** A second line when edited files still need saving. */
  detail?: string;
  confirm: string;
  destructive: boolean;
}

function transferClause(count: number): string {
  return count === 1 ? "1\u00A0transfer is in progress" : `${count}\u00A0transfers are in progress`;
}

function serverClause(count: number): string {
  return count === 1 ? "you’re connected to 1\u00A0server" : `you’re connected to ${count}\u00A0servers`;
}

function editedClause(count: number, mode: ClosePromptMode): string {
  const action = mode === "quit" ? "Quitting Crane" : "Closing the window";
  return count === 1
    ? `1\u00A0edited file hasn’t finished uploading. ${action} keeps a copy you can recover.`
    : `${count}\u00A0edited files haven’t finished uploading. ${action} keeps copies you can recover.`;
}

function count(n: number, one: string, many: string): string {
  return n === 1 ? `1\u00A0${one}` : `${n}\u00A0${many}`;
}

/**
 * What Quit does to in-progress transfers when some can be resumed later.
 * Kept transfers stop now and wait in Interrupted transfers; the rest are
 * cancelled exactly as before.
 */
function keptTransferSentence(transfers: number, kept: number): string {
  if (kept >= transfers) {
    return transfers === 1
      ? "Quitting Crane stops it and keeps it for next launch, where you can review and resume it."
      : "Quitting Crane stops them and keeps them for next launch, where you can review and resume them.";
  }
  const cancelled = transfers - kept;
  return `Quitting Crane keeps ${count(kept, "transfer", "transfers")} for next launch and cancels ${count(
    cancelled,
    "other",
    "others",
  )}, removing ${cancelled === 1 ? "its" : "their"} partial files.`;
}

/** Copy for the close/quit confirmation. Pure so every count and mode is testable. */
export function closePromptCopy(input: ClosePromptCounts & { mode: ClosePromptMode }): ClosePromptCopy {
  const { remote, transfers, editedFiles, mode } = input;
  const kept = mode === "quit" ? Math.min(transfers, Math.max(0, input.keptTransfers ?? 0)) : 0;
  const action = mode === "quit" ? "Quitting Crane" : "Closing the window";
  const edited = editedFiles > 0 ? editedClause(editedFiles, mode) : undefined;
  let body: string;

  if (transfers > 0 && kept > 0) {
    const lead = remote > 0 ? `${transferClause(transfers)} and ${serverClause(remote)}` : transferClause(transfers);
    const disconnect = remote > 0 ? " Crane then disconnects." : "";
    body = `${lead}. ${keptTransferSentence(transfers, kept)}${disconnect}`;
  } else if (remote > 0 && transfers > 0) {
    const transferVerb = transfers === 1 ? "cancels the transfer" : "cancels the transfers";
    body = `${transferClause(transfers)} and ${serverClause(remote)}. ${action} ${transferVerb} and disconnects.`;
  } else if (remote > 0) {
    body = `You’re connected to ${remote}\u00A0${remote === 1 ? "server" : "servers"}. ${action} disconnects ${
      remote === 1 ? "it" : "them"
    }.`;
  } else if (transfers > 0) {
    body =
      transfers === 1
        ? `1\u00A0transfer is in progress. ${action} cancels it and removes its partial files.`
        : `${transfers}\u00A0transfers are in progress. ${action} cancels them and removes their partial files.`;
  } else {
    body = edited ?? "";
  }

  return {
    title: mode === "quit" ? "Quit Crane?" : "Close the window?",
    body,
    ...(edited && body !== edited ? { detail: edited } : {}),
    confirm: mode === "quit" ? "Quit" : "Close",
    // Keeping every transfer cancels nothing; any cancelled one stays destructive.
    destructive: transfers > kept,
  };
}
