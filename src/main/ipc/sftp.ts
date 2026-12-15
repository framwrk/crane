import * as hostKeys from "../services/sftp/host-key-store";
import { BrowserWindow, dialog, ipcMain } from "electron";
import type { ConnectProfile, HostKeyPrompt } from "@shared/sftp/sftp.types";
import { EditChannels, FolderSizeChannels, HostKeyChannels, SftpChannels, UiChannels } from "@shared/ipc/ipc.constants";
import { type HostKeyDecisionInput, SessionManager } from "../services/sftp/session-manager";
import type { PreviewData, SizeTarget } from "@shared/fs/fs.types";
import { EditSessions } from "../services/edit-sessions";
import { FolderSizes } from "../services/folder-size.service";
import { HostKeyPrompter } from "../services/sftp/host-key-prompt";
import type { IpcResult } from "@shared/ipc/ipc.types";
import type { SessionStatusEvent } from "@shared/sftp/sftp.types";
import { SftpService } from "../services/sftp/sftp.service";
import { broadcast } from "../utils/broadcast";
import { getPreferences } from "../services/prefs-store";
import { log } from "../services/logger";
import { randomUUID } from "crypto";

const hostKeyPrompter = new HostKeyPrompter({
  getWindows: () => BrowserWindow.getAllWindows(),
  channel: HostKeyChannels.verify,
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
      broadcast(SftpChannels.status, event);
      for (const listener of statusListeners) listener(event);
    },
  },
  () => ({ autoReconnect: getPreferences().autoReconnect }),
);

export const sftpService = new SftpService(sessionManager);

export const folderSizes = new FolderSizes(sessionManager);

onSessionStatus((event) => {
  if (event.status === "disconnected") folderSizes.forgetSession(event.sessionId);
});

export const editSessions = new EditSessions(
  sessionManager,
  (event) => broadcast(EditChannels.event, event),
  () => {
    const prefs = getPreferences();
    return {
      saveDebounceMs: prefs.editorSaveDebounceMs,
      pollIntervalMs: prefs.editorPollIntervalMs,
      uploadTimeoutMs: prefs.editorUploadTimeoutMs,
    };
  },
  (notice) => broadcast(EditChannels.recoveredNoticeChanged, notice),
);

onSessionStatus((event) => {
  if (event.status === "disconnected") void editSessions.closeSession(event.sessionId);
});

function handle<Args extends unknown[], T>(channel: string, fn: (...args: Args) => T | Promise<T>): void {
  ipcMain.handle(channel, async (_event, ...args): Promise<IpcResult<T>> => {
    try {
      return { ok: true, value: await fn(...(args as Args)) };
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      return { ok: false, error: { code: e.code ?? "EUNKNOWN", message: e.message ?? String(err) } };
    }
  });
}

export function registerSftpHandlers(): void {
  handle(SftpChannels.connect, (profile: ConnectProfile, attemptId?: string) => sessionManager.connect(profile, attemptId));
  handle(SftpChannels.cancelConnect, (attemptId: string) => sessionManager.cancelConnect(attemptId));
  handle(SftpChannels.disconnect, async (sessionId: string) => {
    // Never upload on the way out: abort and keep the edited file instead.
    await editSessions.closeSession(sessionId);
    sessionManager.disconnect(sessionId);
  });
  handle(SftpChannels.reconnect, (sessionId: string) => sessionManager.reconnectNow(sessionId));
  handle(SftpChannels.list, (sessionId: string, dirPath: string) => sftpService.list(sessionId, dirPath));
  handle(SftpChannels.stat, (sessionId: string, p: string) => sftpService.stat(sessionId, p));
  handle(SftpChannels.realpath, (sessionId: string, p: string) => sftpService.realpath(sessionId, p));
  handle(SftpChannels.mkdir, (sessionId: string, p: string) => sftpService.mkdir(sessionId, p));
  handle(SftpChannels.mkdirUnique, (sessionId: string, dirPath: string) => sftpService.mkdirUnique(sessionId, dirPath));
  handle(SftpChannels.rename, (sessionId: string, from: string, to: string) => sftpService.rename(sessionId, from, to));
  handle(SftpChannels.remove, async (sessionId: string, paths: string[]) => {
    for (const p of paths) {
      await sftpService.removeRecursive(sessionId, p);
    }
  });
  handle(SftpChannels.chmod, (sessionId: string, p: string, mode: number) => sftpService.chmod(sessionId, p, mode));
  handle(SftpChannels.readPreview, async (sessionId: string, p: string, maxBytes: number): Promise<PreviewData> => {
    const entry = await sftpService.stat(sessionId, p);
    const buf = await sftpService.readBytes(sessionId, p, maxBytes);
    return {
      base64: buf.toString("base64"),
      totalSize: entry.size,
      truncated: buf.length < entry.size,
    };
  });
  handle(FolderSizeChannels.get, (target: SizeTarget, p: string) => folderSizes.get(target, p));
  handle(FolderSizeChannels.cancel, (target: SizeTarget, p: string) => folderSizes.cancel(target, p));
  handle(FolderSizeChannels.invalidate, (target: SizeTarget, p: string) => folderSizes.invalidate(target, p));
  handle(EditChannels.open, (sessionId: string, remotePath: string) => editSessions.open(sessionId, remotePath));
  handle(EditChannels.recoveredNotice, () => editSessions.recoveredNotice());
  handle(EditChannels.revealRecovered, () => editSessions.revealRecovered());
  handle(EditChannels.dismissRecovered, (ids: string[]) => editSessions.dismissRecovered(ids));
  handle(HostKeyChannels.respond, (requestId: string, trust: boolean) => {
    hostKeyPrompter.respond(requestId, trust);
  });
  handle(UiChannels.pickFile, async (title: string): Promise<string | null> => {
    const win = BrowserWindow.getAllWindows()[0];
    const result = await dialog.showOpenDialog(win, {
      title,
      properties: ["openFile", "showHiddenFiles"],
      defaultPath: `${process.env.HOME}/.ssh`,
    });
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0];
  });
}
