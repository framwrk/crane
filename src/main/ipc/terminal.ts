import * as pty from "node-pty";
import { LocalTerminalSessions, type PtyProcess } from "../services/local-terminal-sessions";
import type { TerminalDataEvent, TerminalExitEvent } from "@shared/terminal/terminal.types";
import { onSessionStatus, sessionManager } from "./sftp";
import type { IpcResult } from "@shared/ipc/ipc.types";
import { TerminalChannels } from "@shared/ipc/ipc.constants";
import { TerminalSessions } from "../services/ssh/terminal-sessions";
import { broadcast } from "../utils/broadcast";
import { ipcMain } from "electron";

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

const terminalHooks = {
  onData: (event: TerminalDataEvent) => broadcast(TerminalChannels.data, event),
  onExit: (event: TerminalExitEvent) => broadcast(TerminalChannels.exit, event),
};

export const terminalSessions = new TerminalSessions(sessionManager, terminalHooks);

/**
 * The real node-pty spawn keeps the service Electron-free for tests. node-pty
 * types its data events as string; with `encoding: null` they are Buffers.
 */
export const localTerminals = new LocalTerminalSessions((file, args, options): PtyProcess => {
  const proc = pty.spawn(file, args, options);
  return {
    write: (data: string): void => proc.write(data),
    kill: (signal?: string): void => proc.kill(signal),
    resize: (cols: number, rows: number): void => proc.resize(cols, rows),
    onData: (listener: (chunk: Buffer) => void): { dispose(): void } =>
      proc.onData((chunk) => listener(chunk as unknown as Buffer)),
    onExit: (listener: (event: { exitCode: number }) => void): { dispose(): void } => proc.onExit((event) => listener(event)),
  };
}, terminalHooks);

onSessionStatus((event) => {
  if (event.status === "disconnected") terminalSessions.closeForSession(event.sessionId);
});

/** Quit and window close: end every local shell and remote terminal. */
export function closeAllTerminals(): void {
  terminalSessions.closeAll();
  localTerminals.closeAll();
}

export function registerTerminalHandlers(): void {
  handle(TerminalChannels.open, (terminalId: string, sessionId: string, cols: number, rows: number) =>
    terminalSessions.open(terminalId, sessionId, cols, rows),
  );
  handle(TerminalChannels.openLocal, (terminalId: string, cwd: string, cols: number, rows: number) =>
    localTerminals.open(terminalId, cwd, cols, rows),
  );
  handle(TerminalChannels.close, (terminalId: string) => {
    terminalSessions.close(terminalId);
    localTerminals.close(terminalId);
  });

  ipcMain.on(TerminalChannels.write, (_event, terminalId: string, data: string) => {
    terminalSessions.write(terminalId, data);
    localTerminals.write(terminalId, data);
  });
  ipcMain.on(TerminalChannels.resize, (_event, terminalId: string, cols: number, rows: number) => {
    terminalSessions.resize(terminalId, cols, rows);
    localTerminals.resize(terminalId, cols, rows);
  });
}
