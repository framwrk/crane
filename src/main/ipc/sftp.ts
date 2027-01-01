import * as hostKeys from "../services/sftp/host-key-store";
import { BrowserWindow, dialog } from "electron";
import type { ConnectProfile, HostKeyPrompt } from "@shared/sftp/sftp.types";
import type { PreviewData, SizeTarget } from "@shared/fs/fs.types";
import { EditSessions } from "../services/edit-sessions";
import { FolderSizes } from "../services/folder-size.service";
import type { HostKeyDecisionInput } from "../services/sftp/connection-adapter";
import { HostKeyPrompter } from "../services/sftp/host-key-prompt";
import { RemoteFiles } from "../services/remote-files/remote-files";
import { SessionManager } from "../services/sftp/session-manager";
import type { SessionStatusEvent } from "@shared/sftp/sftp.types";
import { broadcast } from "../utils/broadcast";
import { getPreferences } from "../services/prefs-store";
import { handle } from "./handle";
import { homedir } from "os";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { join } from "path";
import { log } from "../services/logger";
import { randomUUID } from "crypto";

const hostKeyPrompter = new HostKeyPrompter({
  getWindows: () => BrowserWindow.getAllWindows(),
  channel: ipcContract.hostKeys.onVerify.channel,
  log: (message) => log("warn", message),
});

async function verifyHostKey(input: HostKeyDecisionInput): Promise<boolean> {
  const known = hostKeys.getKnownKey(input.host, input.port, input.keyType);
  if (known && known.fingerprint === input.fingerprint) {
    hostKeys.touchKey(input.host, input.port, input.keyType);
    return true;
  }
  const prompt: HostKeyPrompt = {
    requestId: randomUUID(),
    host: input.host,
    port: input.port,
    keyType: input.keyType,
    fingerprint: input.fingerprint,
    status: known ? "mismatch" : "new",
    ...(known ? { knownFingerprint: known.fingerprint } : {}),
  };
  const trusted = await hostKeyPrompter.prompt(prompt);
  if (trusted) {
    hostKeys.trustKey(input.host, input.port, input.keyType, input.fingerprint);
  }
  return trusted;
}

const statusListeners: ((event: SessionStatusEvent) => void)[] = [];

/** Main-process subscribers (e.g. the transfer queue's auto-pause). */
export function onSessionStatus(listener: (event: SessionStatusEvent) => void): void {
  statusListeners.push(listener);
}

export const sessionManager = new SessionManager(
  {
    verifyHostKey,
    onStatus: (event) => {
      broadcast(ipcContract.sftp.onStatus, event);
      for (const listener of statusListeners) listener(event);
    },
  },
  () => ({ autoReconnect: getPreferences().autoReconnect }),
);

export const remoteFiles = new RemoteFiles(sessionManager);

export const folderSizes = new FolderSizes(remoteFiles);

onSessionStatus((event) => {
  if (event.status !== "disconnected") return;
  folderSizes.forgetSession(event.sessionId);
  remoteFiles.forgetSession(event.sessionId);
});

export const editSessions = new EditSessions(
  sessionManager,
  (event) => broadcast(ipcContract.edit.onEvent, event),
  () => {
    const prefs = getPreferences();
    return {
      saveDebounceMs: prefs.editorSaveDebounceMs,
      pollIntervalMs: prefs.editorPollIntervalMs,
      uploadTimeoutMs: prefs.editorUploadTimeoutMs,
    };
  },
  (notice) => broadcast(ipcContract.edit.onRecoveredNotice, notice),
);

onSessionStatus((event) => {
  if (event.status === "disconnected") void editSessions.closeSession(event.sessionId);
});

export function registerSftpHandlers(): void {
  handle(ipcContract.sftp.connect, (profile: ConnectProfile, attemptId?: string) => sessionManager.connect(profile, attemptId));
  handle(ipcContract.sftp.cancelConnect, (attemptId: string) => sessionManager.cancelConnect(attemptId));
  handle(ipcContract.sftp.disconnect, async (sessionId: string) => {
    // Never upload on the way out: abort and keep the edited file instead.
    await editSessions.closeSession(sessionId);
    sessionManager.disconnect(sessionId);
  });
  handle(ipcContract.sftp.reconnect, (sessionId: string) => sessionManager.reconnectNow(sessionId));
  handle(ipcContract.sftp.list, (sessionId: string, dirPath: string) => remoteFiles.list(sessionId, dirPath));
  handle(ipcContract.sftp.mkdirUnique, (sessionId: string, dirPath: string) => remoteFiles.mkdirUnique(sessionId, dirPath));
  handle(ipcContract.sftp.rename, (sessionId: string, from: string, to: string) => remoteFiles.rename(sessionId, from, to));
  handle(ipcContract.sftp.remove, async (sessionId: string, paths: string[]) => {
    for (const p of paths) {
      await remoteFiles.remove(sessionId, p);
    }
  });
  handle(ipcContract.sftp.chmod, (sessionId: string, p: string, mode: number) => remoteFiles.chmod(sessionId, p, mode));
  handle(ipcContract.sftp.readPreview, async (sessionId: string, p: string, maxBytes: number): Promise<PreviewData> => {
    const entry = await remoteFiles.stat(sessionId, p);
    const buf = await remoteFiles.readBytes(sessionId, p, maxBytes);
    return {
      base64: buf.toString("base64"),
      totalSize: entry.size,
      truncated: buf.length < entry.size,
    };
  });
  handle(ipcContract.folderSize.get, (target: SizeTarget, p: string) => folderSizes.get(target, p));
  handle(ipcContract.folderSize.cancel, (target: SizeTarget, p: string) => folderSizes.cancel(target, p));
  handle(ipcContract.folderSize.invalidate, (target: SizeTarget, p: string) => folderSizes.invalidate(target, p));
  handle(ipcContract.edit.open, (sessionId: string, remotePath: string) => editSessions.open(sessionId, remotePath));
  handle(ipcContract.edit.recoveredNotice, () => editSessions.recoveredNotice());
  handle(ipcContract.edit.revealRecovered, () => editSessions.revealRecovered());
  handle(ipcContract.edit.dismissRecovered, (ids: string[]) => editSessions.dismissRecovered(ids));
  handle(ipcContract.hostKeys.respond, (requestId: string, trust: boolean) => {
    hostKeyPrompter.respond(requestId, trust);
  });
  handle(ipcContract.ui.pickFile, async (title: string): Promise<string | null> => {
    const win = BrowserWindow.getAllWindows()[0];
    const result = await dialog.showOpenDialog(win, {
      title,
      properties: ["openFile", "showHiddenFiles"],
      defaultPath: join(homedir(), ".ssh"),
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });
}
