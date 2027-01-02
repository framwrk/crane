import {
  LocalTerminalSessions,
  type PtyProcess,
  type PtySpawnOptions,
  loginShell,
  windowsShell,
} from "../src/main/services/local-terminal-sessions";
import type { TerminalDataEvent, TerminalExitEvent } from "../src/shared/terminal/terminal.types";
import { expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { isMac, isWindows } from "../src/shared/platform/platform.utils";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

class FakePty implements PtyProcess {
  written: string[] = [];
  resized: Array<[number, number]> = [];
  killed: string | null = null;
  resizeThrows: Error | null = null;
  private dataListener: ((chunk: Buffer) => void) | null = null;
  private exitListener: ((event: { exitCode: number }) => void) | null = null;

  write(data: string): void {
    this.written.push(data);
  }

  kill(signal?: string): void {
    this.killed = signal ?? "SIGHUP";
  }

  resize(cols: number, rows: number): void {
    if (this.resizeThrows) throw this.resizeThrows;
    this.resized.push([cols, rows]);
  }

  onData(listener: (chunk: Buffer) => void): { dispose(): void } {
    this.dataListener = listener;
    return { dispose: () => (this.dataListener = null) };
  }

  onExit(listener: (event: { exitCode: number }) => void): { dispose(): void } {
    this.exitListener = listener;
    return { dispose: () => (this.exitListener = null) };
  }

  emitData(text: string): void {
    this.dataListener?.(Buffer.from(text));
  }

  emitExit(exitCode: number): void {
    this.exitListener?.({ exitCode });
  }
}

interface Harness {
  sessions: LocalTerminalSessions;
  calls: Array<{ file: string; args: string[]; options: PtySpawnOptions }>;
  ptys: FakePty[];
  data: string[];
  raw: TerminalDataEvent[];
  exits: TerminalExitEvent[];
}

function harness(): Harness {
  const calls: Harness["calls"] = [];
  const ptys: FakePty[] = [];
  const data: string[] = [];
  const raw: TerminalDataEvent[] = [];
  const exits: TerminalExitEvent[] = [];
  const sessions = new LocalTerminalSessions(
    (file, args, options) => {
      calls.push({ file, args, options });
      const pty = new FakePty();
      ptys.push(pty);
      return pty;
    },
    {
      onData: (event) => {
        raw.push(event);
        data.push(Buffer.from(event.data).toString("utf8"));
      },
      onExit: (event) => exits.push(event),
    },
  );
  return { sessions, calls, ptys, data, raw, exits };
}

test("spawns the platform's shell in the pane folder", async () => {
  const h = harness();
  const dir = mkdtempSync(join(tmpdir(), "crane-local-terminal-"));
  try {
    await h.sessions.open("t1", dir, 80, 24);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.file).toBe(isWindows ? windowsShell() : loginShell());
    expect(h.calls[0]?.args).toEqual(isWindows ? ["-NoLogo"] : ["-l"]);
    expect(h.calls[0]?.options.cwd).toBe(dir);
    expect(h.calls[0]?.options.cols).toBe(80);
    expect(h.calls[0]?.options.rows).toBe(24);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows gets PowerShell 7 where it is installed, else Windows PowerShell", () => {
  const env = { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", Path: "tools;.;D:\\pwsh" };
  const builtIn = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  expect(windowsShell(env, () => false)).toBe(builtIn);
  expect(windowsShell(env, () => true)).toBe("C:\\Program Files\\PowerShell\\7\\pwsh.exe");
  expect(windowsShell(env, (path) => path.startsWith("D:"))).toBe("D:\\pwsh\\pwsh.exe");
  // A relative folder in PATH would run whatever sits next to where Crane started.
  expect(windowsShell(env, (path) => path.startsWith("tools") || path === "pwsh.exe")).toBe(builtIn);
});

test("clamps dimensions to at least one", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 0, -5);
  expect(h.calls[0]?.options.cols).toBe(1);
  expect(h.calls[0]?.options.rows).toBe(1);
  h.sessions.resize("t1", Number.NaN, 0);
  expect(h.ptys[0]?.resized).toEqual([[1, 1]]);
});

test("the shell environment drops Electron keys and adds LANG only when missing, and never on Windows", async () => {
  const previousLang = process.env.LANG;
  const previousElectron = process.env.ELECTRON_RUN_AS_NODE;
  try {
    delete process.env.LANG;
    process.env.ELECTRON_RUN_AS_NODE = "1";
    const h = harness();
    await h.sessions.open("t1", tmpdir(), 80, 24);
    expect(h.calls[0]?.options.env.TERM).toBe("xterm-256color");
    expect(h.calls[0]?.options.env.COLORTERM).toBe("truecolor");
    expect(h.calls[0]?.options.env.LANG).toBe(isWindows ? undefined : "en_US.UTF-8");
    expect(h.calls[0]?.options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();

    process.env.LANG = "en_GB.UTF-8";
    const second = harness();
    await second.sessions.open("t2", tmpdir(), 80, 24);
    expect(second.calls[0]?.options.env.LANG).toBe("en_GB.UTF-8");
  } finally {
    if (previousLang === undefined) delete process.env.LANG;
    else process.env.LANG = previousLang;
    if (previousElectron === undefined) delete process.env.ELECTRON_RUN_AS_NODE;
    else process.env.ELECTRON_RUN_AS_NODE = previousElectron;
  }
});

test("a missing or gone folder falls back to home", async () => {
  const h = harness();
  await h.sessions.open("t1", "/nonexistent-crane-terminal-dir", 80, 24);
  expect(h.calls[0]?.options.cwd).toBe(homedir());
  const second = harness();
  await second.sessions.open("t2", "", 80, 24);
  expect(second.calls[0]?.options.cwd).toBe(homedir());
});

test("PTY output arrives as a Uint8Array copy", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  h.ptys[0]?.emitData("héllo");
  expect(h.data).toEqual(["héllo"]);
  expect(h.raw[0]?.data).toBeInstanceOf(Uint8Array);
});

test("a natural exit emits once, then the id is free", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  h.ptys[0]?.emitExit(0);
  expect(h.exits).toEqual([{ terminalId: "t1", reason: "exit", exitCode: 0 }]);
  h.ptys[0]?.emitExit(3);
  expect(h.exits).toHaveLength(1);
  await h.sessions.open("t1", tmpdir(), 80, 24);
  expect(h.calls).toHaveLength(2);
});

test("close() kills the shell and emits no exit", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  h.sessions.close("t1");
  expect(h.ptys[0]?.killed).not.toBeNull();
  expect(h.exits).toEqual([]);
  h.ptys[0]?.emitExit(0);
  expect(h.exits).toEqual([]);
});

test("unknown ids are no-ops", async () => {
  const h = harness();
  expect(() => h.sessions.write("nope", "ls\n")).not.toThrow();
  expect(() => h.sessions.resize("nope", 80, 24)).not.toThrow();
  expect(() => h.sessions.close("nope")).not.toThrow();
  expect(h.calls).toHaveLength(0);
});

test("a resize racing the PTY close is a no-op until onExit lands", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  const pty = h.ptys[0]!;
  pty.resizeThrows = new Error("ioctl(2) failed, EBADF");
  expect(() => h.sessions.resize("t1", 100, 30)).not.toThrow();
  expect(h.exits).toEqual([]);
  pty.emitExit(0);
  expect(h.exits).toEqual([{ terminalId: "t1", reason: "exit", exitCode: 0 }]);
  expect(() => h.sessions.resize("t1", 100, 30)).not.toThrow();
  expect(h.exits).toHaveLength(1);
});

test("an unexpected resize failure takes the error path instead of escaping", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  h.ptys[0]!.resizeThrows = new Error("boom");
  h.sessions.resize("t1", 100, 30);
  expect(h.exits).toEqual([{ terminalId: "t1", reason: "error", message: "boom" }]);
  // release() forgets the session, so the error path itself must end the shell.
  expect(h.ptys[0]?.killed).not.toBeNull();
  expect(() => h.sessions.close("t1")).not.toThrow();
  expect(() => h.sessions.resize("t1", 100, 30)).not.toThrow();
  expect(h.exits).toHaveLength(1);
});

test.skipIf(isWindows)("an unusable account shell falls back to one the system always has", () => {
  expect(loginShell("/nonexistent-crane-shell")).toBe(isMac ? "/bin/zsh" : "/bin/sh");
  // A usable account shell that is not the fallback must be kept: on a machine
  // whose account shell IS the fallback, the assertion above alone cannot catch
  // a loginShell that ignores its argument.
  for (const shell of ["/bin/sh", "/bin/bash"]) expect(loginShell(shell)).toBe(shell);
  expect(loginShell("")).toBe(loginShell());
});

test("closeAll kills every shell and emits no exit events", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  await h.sessions.open("t2", tmpdir(), 80, 24);
  h.sessions.closeAll();
  expect(h.ptys[0]?.killed).not.toBeNull();
  expect(h.ptys[1]?.killed).not.toBeNull();
  expect(h.exits).toEqual([]);
  h.ptys[0]?.emitExit(0);
  h.ptys[1]?.emitExit(0);
  expect(h.exits).toEqual([]);
});

test("closeAllTerminals ends both the SSH and the local sessions", async () => {
  const source = await Bun.file(join(import.meta.dir, "../src/main/ipc/terminal.ts")).text();
  const body = source.slice(
    source.indexOf("export function closeAllTerminals"),
    source.indexOf("export function registerTerminalHandlers"),
  );
  expect(body).toContain("terminalSessions.closeAll()");
  expect(body).toContain("localTerminals.closeAll()");
});

test("a duplicate id reuses the shell for the same folder and is EEXIST for another", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  await h.sessions.open("t1", tmpdir(), 80, 24);
  expect(h.calls).toHaveLength(1);
  await expect(h.sessions.open("t1", "/nonexistent-crane-terminal-dir", 80, 24)).rejects.toMatchObject({
    code: "EEXIST",
  });
});

test("an empty write is ignored", async () => {
  const h = harness();
  await h.sessions.open("t1", tmpdir(), 80, 24);
  h.sessions.write("t1", "");
  expect(h.ptys[0]?.written).toEqual([]);
});

/**
 * A real PTY round-trip. Under Bun, node-pty spawns the helper but its
 * PTY read side never delivers data (probed here at startup), so the smoke
 * test is skipped with a message; the shipped Electron runtime is unaffected.
 */
const probeDir = mkdtempSync(join(tmpdir(), "crane-pty-probe-"));
const ptyUsable = await (async (): Promise<boolean> => {
  try {
    const pty = await import("node-pty");
    const proc = pty.spawn("/bin/sh", ["-c", "pwd"], {
      cwd: probeDir,
      cols: 80,
      rows: 24,
      encoding: null,
    });
    return await new Promise<boolean>((resolve) => {
      let got = false;
      proc.onData((chunk: string | Buffer) => {
        if (chunk.length) got = true;
      });
      setTimeout(() => {
        try {
          proc.kill();
        } catch {
          // Already gone.
        }
        setTimeout(() => resolve(got), 200);
      }, 2000);
    });
  } catch (err) {
    console.log(`node-pty unusable under Bun: ${(err as Error).message}`);
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();

if (!ptyUsable) {
  test.skip("real spawn relays PTY data (skipped: node-pty I/O does not work under Bun)");
} else {
  test("real spawn relays PTY data", async () => {
    const h = harness();
    const dir = mkdtempSync(join(tmpdir(), "crane-local-terminal-"));
    try {
      // The fake spawn is replaced with the real node-pty spawn for this check.
      const pty = await import("node-pty");
      const real = new LocalTerminalSessions((file, args, options) => pty.spawn(file, args, options) as unknown as PtyProcess, {
        onData: (event) => h.data.push(Buffer.from(event.data).toString("utf8")),
        onExit: (event) => h.exits.push(event),
      });
      await real.open("real", dir, 80, 24);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !h.data.join("").includes(dir)) await new Promise((r) => setTimeout(r, 50));
      expect(h.data.join("").length).toBeGreaterThan(0);
      real.close("real");
      expect(h.exits).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
