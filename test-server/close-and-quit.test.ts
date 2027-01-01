import { CloseAndQuit, type GuardedWindow, PROMPT_ACK_TIMEOUT_MS } from "../src/main/services/close-and-quit";
import type { ClosePromptCounts, ClosePromptRequest } from "../src/shared/ipc/ipc-api.types";
import { describe, expect, test } from "bun:test";
import { CLEANUP_TIMEOUT_MS } from "../src/main/services/cleanup";
import type { ClosePromptMode } from "../src/shared/window/close-prompt";

const IDLE: ClosePromptCounts = { remote: 0, transfers: 0, editedFiles: 0, keptTransfers: 0 };
const BUSY: ClosePromptCounts = { remote: 1, transfers: 2, editedFiles: 0, keptTransfers: 1 };

interface TransferStop {
  timedOut: boolean;
  remaining: number;
  suspended: number;
}

interface NativePrompt {
  title: string;
  answer(confirmed: boolean): void;
  fail(error: Error): void;
}

/** Lets every pending promise callback run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * Stands in for Electron and the renderer: `quit` and `close` raise the same
 * holdable events, timers only move with `advance`, and transfers stop when a
 * test calls `finishTransfers`.
 */
class FakeApp {
  counts = BUSY;
  exited = false;
  sealed = false;
  windows = 0;
  windowOpen = false;
  rendererAlive = true;
  forward = 0;
  calls: string[] = [];
  logs: string[] = [];
  prompts: Array<{ mode: ClosePromptMode; request: ClosePromptRequest }> = [];
  native: NativePrompt[] = [];
  closeEdits: () => Promise<unknown> = async () => {};
  readonly guard: CloseAndQuit;
  private now = 0;
  private timers: Array<{ at: number; fn: () => void }> = [];
  private later: Array<() => void> = [];
  private transferStops: Array<(result: TransferStop) => void> = [];
  private window: GuardedWindow | null = null;

  constructor(closeQuits = false) {
    this.guard = new CloseAndQuit({
      closeQuits,
      work: {
        counts: () => this.counts,
        seal: () => {
          this.sealed = true;
        },
        unseal: () => {
          this.sealed = false;
        },
        cancelTransfers: () => this.stopTransfers("cancel"),
        suspendTransfers: () => this.stopTransfers("suspend"),
        closeEdits: () => this.closeEdits(),
        closeTerminals: () => this.calls.push("terminals"),
        disconnectAll: () => {
          this.calls.push("disconnect");
          this.counts = IDLE;
        },
      },
      openWindow: () => this.openWindow(),
      stopWatching: () => this.calls.push("stopWatching"),
      quit: () => this.quit(),
      after: (ms, fn) => {
        const timer = { at: this.now + ms, fn };
        this.timers.push(timer);
        return () => {
          this.timers = this.timers.filter((other) => other !== timer);
        };
      },
      soon: (fn) => this.later.push(fn),
      log: (...parts) => this.logs.push(parts.join(" ")),
    });
    this.openWindow();
  }

  /** ⌘Q. */
  quit(): void {
    let held = false;
    this.guard.quitRequested({
      preventDefault: () => {
        held = true;
      },
    });
    if (!held) this.exited = true;
  }

  /** The red button. */
  close(): void {
    this.window?.close();
  }

  advance(ms: number): void {
    this.now += ms;
    const due = this.timers.filter((timer) => timer.at <= this.now);
    this.timers = this.timers.filter((timer) => timer.at > this.now);
    for (const timer of due) timer.fn();
  }

  /** Settle promises, then run what was deferred a macrotask. */
  async flush(): Promise<void> {
    await settle();
    for (const fn of this.later.splice(0)) fn();
    await settle();
  }

  resolveTransfers(result: Partial<TransferStop> = {}): void {
    for (const stop of this.transferStops.splice(0)) stop({ timedOut: false, remaining: 0, suspended: 0, ...result });
  }

  async finishTransfers(result: Partial<TransferStop> = {}): Promise<void> {
    this.resolveTransfers(result);
    await this.flush();
  }

  lastPrompt(): { mode: ClosePromptMode; id: string } {
    const prompt = this.prompts.at(-1);
    if (!prompt) throw new Error("No prompt was sent");
    return { mode: prompt.mode, id: prompt.request.requestId };
  }

  confirmLastPrompt(): void {
    const { mode, id } = this.lastPrompt();
    this.guard.promptConfirmed(mode, id);
  }

  count(call: string): number {
    return this.calls.filter((other) => other === call).length;
  }

  private stopTransfers(kind: "cancel" | "suspend"): Promise<TransferStop> {
    this.calls.push(kind);
    return new Promise((resolve) => this.transferStops.push(resolve));
  }

  private openWindow(): void {
    let open = true;
    this.windows += 1;
    this.windowOpen = true;
    this.window = {
      canAnswer: () => open && this.rendererAlive,
      bringForward: () => {
        this.forward += 1;
      },
      sendPrompt: (mode, request) => this.prompts.push({ mode, request }),
      askNative: (copy) =>
        new Promise((resolve, reject) => {
          this.native.push({ title: copy.title, answer: resolve, fail: reject });
        }),
      close: () => {
        if (!open) return;
        let held = false;
        this.guard.windowClosing({
          preventDefault: () => {
            held = true;
          },
        });
        if (held) return;
        open = false;
        this.windowOpen = false;
        this.guard.windowClosed();
      },
    };
    this.guard.windowOpened(this.window);
  }
}

describe("closing the window", () => {
  test("closes without asking when nothing is running", async () => {
    const app = new FakeApp();
    app.counts = IDLE;
    app.close();
    expect(app.windowOpen).toBe(false);
    expect(app.prompts).toEqual([]);
    expect(app.sealed).toBe(true);

    await app.finishTransfers();
    expect(app.calls).toEqual(["cancel", "terminals", "disconnect"]);
    expect(app.sealed).toBe(false);
    expect(app.exited).toBe(false);
  });

  test("confirming cancels transfers, then accepts work again", async () => {
    const app = new FakeApp();
    app.close();
    expect(app.windowOpen).toBe(true);
    expect(app.sealed).toBe(false);
    app.confirmLastPrompt();
    expect(app.windowOpen).toBe(false);
    expect(app.sealed).toBe(true);

    await app.finishTransfers();
    expect(app.count("cancel")).toBe(1);
    expect(app.count("suspend")).toBe(0);
    expect(app.sealed).toBe(false);
  });

  test("a repeated request sends new counts and retires the older id", () => {
    const app = new FakeApp();
    app.close();
    const first = app.lastPrompt();
    app.counts = { ...BUSY, transfers: 5 };
    app.close();
    expect(app.prompts.map((prompt) => prompt.request.transfers)).toEqual([2, 5]);

    app.guard.promptConfirmed("close", first.id);
    app.guard.promptCanceled(first.id);
    expect(app.windowOpen).toBe(true);

    app.confirmLastPrompt();
    expect(app.windowOpen).toBe(false);
  });

  test("a crashed renderer never traps the window open", () => {
    const app = new FakeApp();
    app.rendererAlive = false;
    app.close();
    expect(app.windowOpen).toBe(false);
    expect(app.prompts).toEqual([]);
  });

  test("a reopened window asks again", async () => {
    const app = new FakeApp();
    app.close();
    app.confirmLastPrompt();
    await app.finishTransfers();
    app.guard.activated();
    expect(app.windowOpen).toBe(true);

    app.counts = BUSY;
    app.close();
    expect(app.windowOpen).toBe(true);
    expect(app.prompts).toHaveLength(2);
  });
});

describe("closing the window on Windows", () => {
  test("quits Crane, keeping recoverable transfers", async () => {
    const app = new FakeApp(true);
    app.close();
    await app.flush();
    expect(app.windowOpen).toBe(true);
    expect(app.lastPrompt().mode).toBe("quit");

    app.confirmLastPrompt();
    await app.finishTransfers({ suspended: 1 });
    expect(app.calls).toEqual(["stopWatching", "suspend", "terminals", "disconnect"]);
    expect(app.exited).toBe(true);
    // Electron closes the window itself as it exits, so nothing may hold it then.
    app.close();
    expect(app.windowOpen).toBe(false);
  });

  test("asks once, and only when something is running", async () => {
    const busy = new FakeApp(true);
    busy.close();
    busy.close();
    await busy.flush();
    expect(busy.prompts).toHaveLength(1);

    const idle = new FakeApp(true);
    idle.counts = IDLE;
    idle.close();
    await idle.flush();
    await idle.finishTransfers();
    expect(idle.prompts).toEqual([]);
    expect(idle.exited).toBe(true);
  });

  test("a crashed renderer never traps the window open", async () => {
    const app = new FakeApp(true);
    app.rendererAlive = false;
    app.close();
    await app.flush();
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });
});

describe("quitting", () => {
  test("an idle quit cleans up without asking, then exits", async () => {
    const app = new FakeApp();
    app.counts = IDLE;
    app.quit();
    expect(app.prompts).toEqual([]);
    expect(app.count("stopWatching")).toBe(1);
    expect(app.exited).toBe(false);

    await app.finishTransfers();
    expect(app.count("suspend")).toBe(1);
    expect(app.exited).toBe(true);
  });

  test("the final request waits a macrotask after cleanup settles", async () => {
    const app = new FakeApp();
    app.quit();
    app.confirmLastPrompt();
    app.resolveTransfers();
    await settle();
    expect(app.count("disconnect")).toBe(1);
    expect(app.exited).toBe(false);

    await app.flush();
    expect(app.exited).toBe(true);
  });

  test("confirming keeps recoverable transfers and stays sealed until exit", async () => {
    const app = new FakeApp();
    app.quit();
    expect(app.forward).toBe(1);
    expect(app.lastPrompt().mode).toBe("quit");
    app.confirmLastPrompt();
    expect(app.sealed).toBe(true);
    expect(app.exited).toBe(false);

    await app.finishTransfers({ suspended: 1 });
    expect(app.calls).toEqual(["stopWatching", "suspend", "terminals", "disconnect"]);
    expect(app.logs).toContain("quit 1 transfer(s) kept for the next launch");
    expect(app.sealed).toBe(true);
    expect(app.exited).toBe(true);
  });

  test("⌘Q again during cleanup waits for the same pass", async () => {
    const app = new FakeApp();
    app.quit();
    app.confirmLastPrompt();
    app.quit();
    app.quit();
    expect(app.exited).toBe(false);
    expect(app.prompts).toHaveLength(1);

    await app.finishTransfers();
    expect(app.exited).toBe(true);
    expect(app.count("suspend")).toBe(1);
    expect(app.count("stopWatching")).toBe(1);
  });

  test("cancel, then quit again, asks again", async () => {
    const app = new FakeApp();
    app.quit();
    const first = app.lastPrompt();
    app.quit();
    expect(app.prompts).toHaveLength(1);

    app.guard.promptCanceled(first.id);
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(app.native).toHaveLength(0);
    expect(app.sealed).toBe(false);

    app.quit();
    expect(app.prompts).toHaveLength(2);
    app.guard.promptConfirmed("quit", first.id);
    expect(app.sealed).toBe(false);
    app.confirmLastPrompt();
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });

  test("quits without asking when the renderer has crashed", async () => {
    const app = new FakeApp();
    app.rendererAlive = false;
    app.quit();
    expect(app.prompts).toEqual([]);
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });
});

describe("close and quit together", () => {
  test("⌘Q replaces an open close prompt", async () => {
    const app = new FakeApp();
    app.close();
    const close = app.lastPrompt();
    app.quit();
    expect(app.lastPrompt().mode).toBe("quit");

    app.guard.promptConfirmed("close", close.id);
    app.guard.promptCanceled(close.id);
    expect(app.windowOpen).toBe(true);

    app.guard.promptAcknowledged(app.lastPrompt().id);
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(app.native).toHaveLength(0);

    app.confirmLastPrompt();
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });

  test("a close request never replaces an open quit prompt", () => {
    const app = new FakeApp();
    app.quit();
    app.close();
    expect(app.windowOpen).toBe(true);
    expect(app.prompts.map((prompt) => prompt.mode)).toEqual(["quit"]);

    app.guard.promptCanceled(app.lastPrompt().id);
    app.close();
    expect(app.prompts.map((prompt) => prompt.mode)).toEqual(["quit", "close"]);
  });

  test("confirming with the other prompt's channel does nothing", () => {
    const app = new FakeApp();
    app.close();
    app.guard.promptConfirmed("quit", app.lastPrompt().id);
    expect(app.sealed).toBe(false);
    expect(app.windowOpen).toBe(true);
  });

  test("closing the window during quit cleanup does not ask or start a second pass", async () => {
    const app = new FakeApp();
    app.quit();
    app.confirmLastPrompt();
    app.close();
    expect(app.windowOpen).toBe(false);
    expect(app.prompts).toHaveLength(1);
    await app.finishTransfers();
    expect(app.count("cancel")).toBe(0);
    expect(app.count("suspend")).toBe(1);
    expect(app.exited).toBe(true);
  });

  test("a quit during window-close cleanup shares its pass and stays sealed", async () => {
    const app = new FakeApp();
    app.close();
    app.confirmLastPrompt();
    app.quit();
    expect(app.exited).toBe(false);
    await app.finishTransfers();
    expect(app.count("cancel")).toBe(1);
    expect(app.count("suspend")).toBe(0);
    expect(app.sealed).toBe(true);
    expect(app.exited).toBe(true);
  });
});

describe("a prompt that is never acknowledged", () => {
  test("becomes a native prompt that can be confirmed", async () => {
    const app = new FakeApp();
    app.quit();
    app.advance(PROMPT_ACK_TIMEOUT_MS - 1);
    expect(app.native).toHaveLength(0);
    app.advance(1);
    expect(app.native.map((prompt) => prompt.title)).toEqual(["Quit Crane?"]);

    // The in-app prompt it replaced no longer counts.
    app.confirmLastPrompt();
    expect(app.sealed).toBe(false);

    app.native[0].answer(true);
    await settle();
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });

  test("keeps the window when the native prompt is cancelled, and can ask again", async () => {
    const app = new FakeApp();
    app.close();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    app.native[0].answer(false);
    await settle();
    expect(app.windowOpen).toBe(true);
    expect(app.sealed).toBe(false);

    app.close();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(app.native).toHaveLength(2);
    app.native[1].answer(true);
    await settle();
    expect(app.windowOpen).toBe(false);
  });

  test("never stacks a second native prompt", () => {
    const app = new FakeApp();
    app.close();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    app.close();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(app.native).toHaveLength(1);
  });

  test("an acknowledged prompt never becomes native", () => {
    const app = new FakeApp();
    app.close();
    app.guard.promptAcknowledged(app.lastPrompt().id);
    app.advance(PROMPT_ACK_TIMEOUT_MS * 10);
    expect(app.native).toHaveLength(0);
    app.confirmLastPrompt();
    expect(app.windowOpen).toBe(false);
  });

  test("goes ahead when the work finished or the renderer died while waiting", () => {
    const finished = new FakeApp();
    finished.close();
    finished.counts = IDLE;
    finished.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(finished.native).toHaveLength(0);
    expect(finished.windowOpen).toBe(false);

    const crashed = new FakeApp();
    crashed.close();
    crashed.rendererAlive = false;
    crashed.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(crashed.native).toHaveLength(0);
    expect(crashed.windowOpen).toBe(false);
  });

  test("goes ahead when the native prompt fails", async () => {
    const app = new FakeApp();
    app.close();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    app.native[0].fail(new Error("no sheet"));
    await settle();
    expect(app.windowOpen).toBe(false);
    expect(app.logs).toContain("window close native prompt failed: no sheet");
  });
});

describe("the Dock icon", () => {
  test("opens a window only when none is open", async () => {
    const app = new FakeApp();
    app.guard.activated();
    expect(app.windows).toBe(1);

    app.counts = IDLE;
    app.close();
    await app.finishTransfers();
    app.guard.activated();
    expect(app.windows).toBe(2);
  });

  test("waits for close cleanup, then opens one window that can queue work", async () => {
    const app = new FakeApp();
    app.close();
    app.confirmLastPrompt();
    app.guard.activated();
    app.guard.activated();
    expect(app.windows).toBe(1);

    await app.finishTransfers();
    expect(app.windows).toBe(2);
    expect(app.sealed).toBe(false);
  });

  test("does nothing during a quit", async () => {
    const app = new FakeApp();
    app.quit();
    app.confirmLastPrompt();
    app.close();
    app.guard.activated();
    await app.finishTransfers();
    expect(app.windows).toBe(1);
    expect(app.exited).toBe(true);
  });

  test("a quit cancels a reopen that was waiting for cleanup", async () => {
    const app = new FakeApp();
    app.close();
    app.confirmLastPrompt();
    app.guard.activated();
    app.quit();
    await app.finishTransfers();
    expect(app.windows).toBe(1);
    expect(app.exited).toBe(true);
  });
});

describe("cleanup that cannot finish", () => {
  test("a hung edit close is cut off so the quit still exits", async () => {
    const app = new FakeApp();
    app.counts = { ...BUSY, editedFiles: 3 };
    app.closeEdits = () => new Promise(() => {});
    app.quit();
    app.confirmLastPrompt();
    await app.finishTransfers();
    expect(app.exited).toBe(false);
    expect(app.count("disconnect")).toBe(0);

    app.advance(CLEANUP_TIMEOUT_MS);
    await app.flush();
    expect(app.count("disconnect")).toBe(1);
    expect(app.logs.some((line) => line.includes("3 edited file(s) still closing"))).toBe(true);
    expect(app.exited).toBe(true);
  });

  test("transfers that outlast their timeout are logged and the quit still exits", async () => {
    const app = new FakeApp();
    app.quit();
    app.confirmLastPrompt();
    await app.finishTransfers({ timedOut: true, remaining: 2 });
    expect(app.logs).toContain("quit 2 transfer(s) still cleaning up after the timeout");
    expect(app.exited).toBe(true);
  });

  test("a failed cleanup is logged and the quit still exits", async () => {
    const app = new FakeApp();
    app.closeEdits = () => {
      throw new Error("disk gone");
    };
    app.quit();
    app.confirmLastPrompt();
    await app.flush();
    expect(app.logs).toContain("quit transfer cleanup failed: disk gone");
    expect(app.exited).toBe(true);
  });
});

describe("restarting for an update", () => {
  test("keeps running transfers for the next launch and never asks", async () => {
    const app = new FakeApp();
    void app.guard.updateReady();
    expect(app.sealed).toBe(true);
    app.quit();
    app.close();
    expect(app.prompts).toEqual([]);
    expect(app.exited).toBe(false);

    await app.finishTransfers({ suspended: 2 });
    expect(app.count("suspend")).toBe(1);
    expect(app.exited).toBe(true);
  });

  test("drops an open prompt, so it cannot turn native during cleanup", async () => {
    const app = new FakeApp();
    app.quit();
    void app.guard.updateReady();
    app.advance(PROMPT_ACK_TIMEOUT_MS);
    expect(app.native).toHaveLength(0);
    await app.finishTransfers();
    expect(app.exited).toBe(true);
  });
});
