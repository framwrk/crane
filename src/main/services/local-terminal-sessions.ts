import type { TerminalDataEvent, TerminalExitEvent } from "@shared/terminal/terminal.types";
import { accessSync, constants, existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isMac, isWindows } from "@shared/platform/platform.utils";
import { localPath } from "@shared/path/path.utils";
import { systemEnv } from "./linux-package";
import { win32 } from "node:path";

export interface TerminalSessionsHooks {
  onData(event: TerminalDataEvent): void;
  onExit(event: TerminalExitEvent): void;
}

/** The slice of node-pty's `spawn` and `IPty` the service needs. */
export interface PtySpawnOptions {
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  encoding: null;
}

export interface PtyProcess {
  write(data: string): void;
  kill(signal?: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (chunk: Buffer) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void };
}

export type PtySpawn = (file: string, args: string[], options: PtySpawnOptions) => PtyProcess;

interface LocalTerminal {
  terminalId: string;
  cwd: string;
  process: PtyProcess;
  disposers: Array<{ dispose(): void }>;
  finished: boolean;
}

/**
 * The user's login shell, or the one every Mac or Linux system has when the
 * account's shell is missing or not executable: that spawn would exit 1 and only toast "Terminal session
 * ended". Tests may pass an account shell explicitly.
 */
export function loginShell(accountShell?: string | null): string {
  const fallback = isMac ? "/bin/zsh" : "/bin/sh";
  let shell: string;
  try {
    shell = accountShell || userInfo().shell || fallback;
  } catch {
    shell = fallback;
  }
  try {
    accessSync(shell, constants.X_OK);
  } catch {
    return fallback;
  }
  return shell;
}

/** PowerShell 7 when it is installed, else the Windows PowerShell every PC has. */
export function windowsShell(env: NodeJS.ProcessEnv = process.env, exists: (path: string) => boolean = existsSync): string {
  // Only absolute folders: a relative PATH entry could run a file from wherever Crane started.
  const folders = (env.PATH ?? env.Path ?? "").split(";").filter((dir) => win32.isAbsolute(dir));
  if (env.ProgramFiles) folders.unshift(win32.join(env.ProgramFiles, "PowerShell", "7"));
  const installed = folders.map((dir) => win32.join(dir, "pwsh.exe")).find(exists);
  return installed ?? win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function dimension(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 1;
}

function codedError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

/** node-pty reports a PTY fd that is already closed as a failed ioctl, and says so in words on Windows. */
function ptyClosing(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("ioctl") || message.includes("EBADF") || message.includes("already exited");
}

function existingDir(cwd: string): string {
  if (!cwd) return homedir();
  try {
    accessSync(cwd, constants.X_OK);
    return localPath.toNative(cwd);
  } catch {
    return homedir();
  }
}

/**
 * Interactive login shell per terminal id, run in a PTY. `encoding: null`
 * keeps output as whole buffers, so multi-byte UTF-8 never splits.
 */
export class LocalTerminalSessions {
  private terminals = new Map<string, LocalTerminal>();

  constructor(
    private spawn: PtySpawn,
    private hooks: TerminalSessionsHooks,
  ) {}

  async open(terminalId: string, cwd: string, cols: number, rows: number): Promise<void> {
    const existing = this.terminals.get(terminalId);
    if (existing) {
      // Same pane re-entry (React StrictMode double-mount) reuses the shell;
      // a different folder for an open id is a genuine conflict.
      if (existing.cwd === cwd) return;
      throw codedError("EEXIST", "A terminal is already open for this pane");
    }
    const [file, args] = isWindows ? [windowsShell(), ["-NoLogo"]] : [loginShell(), ["-l"]];
    const process = this.spawn(file, args, {
      cwd: existingDir(cwd),
      env: shellEnv(),
      cols: dimension(cols),
      rows: dimension(rows),
      encoding: null,
    });
    const terminal: LocalTerminal = { terminalId, cwd, process, disposers: [], finished: false };
    this.terminals.set(terminalId, terminal);
    terminal.disposers = [
      process.onData((chunk) => {
        if (terminal.finished) return;
        this.hooks.onData({ terminalId, data: Uint8Array.from(chunk) });
      }),
      process.onExit((event) => {
        if (terminal.finished) return;
        this.release(terminal, {
          terminalId,
          reason: "exit",
          ...(typeof event?.exitCode === "number" ? { exitCode: event.exitCode } : {}),
        });
      }),
    ];
  }

  write(terminalId: string, data: string): void {
    const process = this.terminals.get(terminalId)?.process;
    if (!process || !data) return;
    process.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    try {
      terminal.process.resize(dimension(cols), dimension(rows));
    } catch (err) {
      // A resize can race the PTY's own close: the fd is already gone (EBADF)
      // and onExit lands a moment later, so that case stays a no-op. Anything
      // else is unexpected and takes the one-shot error/cleanup path instead of
      // escaping into the ipcMain handler.
      if (ptyClosing(err)) return;
      const message = err instanceof Error && err.message ? err.message : String(err);
      this.release(terminal, { terminalId, reason: "error", message });
      // release() drops the session, so nothing else can kill this shell later.
      try {
        terminal.process.kill();
      } catch {
        // Already gone.
      }
    }
  }

  /** User-initiated close: the renderer already knows, so emit no exit. */
  close(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return;
    this.release(terminal);
    try {
      terminal.process.kill();
    } catch {
      // Already gone.
    }
  }

  closeAll(): void {
    for (const terminalId of [...this.terminals.keys()]) this.close(terminalId);
  }

  private release(terminal: LocalTerminal, event?: TerminalExitEvent): void {
    if (terminal.finished) return;
    terminal.finished = true;
    this.terminals.delete(terminal.terminalId);
    for (const disposer of terminal.disposers) {
      try {
        disposer.dispose();
      } catch {
        // Already disposed.
      }
    }
    if (event) this.hooks.onExit(event);
  }
}

/** The app's environment, minus Electron's and AppImage's own keys, ready for a shell. */
function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(systemEnv())) {
    if (key.startsWith("ELECTRON_")) continue;
    if (value !== undefined) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  if (!env.LANG && !isWindows) env.LANG = "en_US.UTF-8";
  return env;
}
