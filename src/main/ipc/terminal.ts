import * as pty from "node-pty";
import { LocalTerminalSessions, type PtyProcess } from "../services/local-terminal-sessions";
import type { TerminalDataEvent, TerminalExitEvent } from "@shared/terminal/terminal.types";
import { handle, handleSend } from "./handle";
import { onSessionStatus, sessionManager } from "./sftp";
import { TerminalSessions } from "../services/ssh/terminal-sessions";
import { broadcast } from "../utils/broadcast";
import { ipcContract } from "@shared/ipc/ipc-contract";

const terminalHooks = {
  onData: (event: TerminalDataEvent) => broadcast(ipcContract.terminal.onData, event),
  onExit: (event: TerminalExitEvent) => broadcast(ipcContract.terminal.onExit, event),
};

export const terminalSessions = new TerminalSessions(sessionManager, terminalHooks);

/**
 * The real node-pty spawn keeps the service Electron-free for tests. node-pty
 * types its data events as string; with `encoding: null` they are Buffers,
 * except on Windows, which always decodes whole UTF-8 characters itself.
 */
export const localTerminals = new LocalTerminalSessions((file, args, options): PtyProcess => {
  const proc = pty.spawn(file, args, options);
  return {
    write: (data: string): void => proc.write(data),
    kill: (signal?: string): void => proc.kill(signal),
    resize: (cols: number, rows: number): void => proc.resize(cols, rows),
    onData: (listener: (chunk: Buffer) => void): { dispose(): void } =>
      proc.onData((chunk: string | Buffer) => listener(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk)),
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
  handle(ipcContract.terminal.open, (terminalId: string, sessionId: string, cols: number, rows: number) =>
    terminalSessions.open(terminalId, sessionId, cols, rows),
  );
  handle(ipcContract.terminal.openLocal, (terminalId: string, cwd: string, cols: number, rows: number) =>
    localTerminals.open(terminalId, cwd, cols, rows),
  );
  handle(ipcContract.terminal.close, (terminalId: string) => {
    terminalSessions.close(terminalId);
    localTerminals.close(terminalId);
  });

  handleSend(ipcContract.terminal.write, (terminalId: string, data: string) => {
    terminalSessions.write(terminalId, data);
    localTerminals.write(terminalId, data);
  });
  handleSend(ipcContract.terminal.resize, (terminalId: string, cols: number, rows: number) => {
    terminalSessions.resize(terminalId, cols, rows);
    localTerminals.resize(terminalId, cols, rows);
  });
}
