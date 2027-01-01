/**
 * Every decision about closing the window and quitting Crane, and the state
 * those decisions share: what is confirmed, which prompt is open and how long
 * it has to be acknowledged, the one cleanup pass, and a reopen that has to
 * wait for it. `index.ts` passes events in; the host and window adapters carry
 * out the result, so the order of events can be tested without Electron.
 *
 * Streams abort when the process exits, so an active transfer's `finally`
 * staging cleanup never runs and its `.crane-part` files are left on the
 * destination. Every quit path therefore stops transfers and waits (bounded)
 * for that cleanup before Electron quits.
 */
import { type After, CLEANUP_TIMEOUT_MS, type CleanupResult, runCleanup } from "./cleanup";
import { type ClosePromptCopy, type ClosePromptMode, closePromptCopy } from "@shared/window/close-prompt";
import type { ClosePromptCounts, ClosePromptRequest } from "@shared/ipc/ipc-api.types";
import { randomUUID } from "node:crypto";

/** How long the renderer has to acknowledge a prompt before the native one replaces it. */
export const PROMPT_ACK_TIMEOUT_MS = 2_000;

/** An Electron event that can be held. */
export interface HoldableEvent {
  preventDefault(): void;
}

/** One open window. A prompt keeps the window it was shown on, even if another opens later. */
export interface GuardedWindow {
  /** False once the window is destroyed or its renderer is gone or crashed. */
  canAnswer(): boolean;
  bringForward(): void;
  /** Show or update the in-app prompt; the renderer acknowledges with the request id. */
  sendPrompt(mode: ClosePromptMode, request: ClosePromptRequest): void;
  /** Show the native prompt; resolves true when the user confirms. */
  askNative(copy: ClosePromptCopy): Promise<boolean>;
  /** Ask the window to close, which raises `windowClosing`. Does nothing once destroyed. */
  close(): void;
}

/** Transfers, edited files, terminals and sessions. */
export interface LiveWork {
  counts(): ClosePromptCounts;
  /** Refuse new transfers and edit uploads. Safe to repeat. */
  seal(): void;
  /** Accept them again after a window close that did not become a quit. */
  unseal(): void;
  cancelTransfers(): Promise<{ timedOut: boolean; remaining: number }>;
  /** Keep recoverable transfers for the next launch and cancel the rest. */
  suspendTransfers(): Promise<{ timedOut: boolean; remaining: number; suspended: number }>;
  closeEdits(): Promise<unknown>;
  closeTerminals(): void;
  disconnectAll(): void;
}

export interface CloseAndQuitHost {
  work: LiveWork;
  /** True on Windows, which has no Dock to reopen a window from: closing the window quits Crane. */
  closeQuits: boolean;
  /** Create the window; the host reports it back through `windowOpened`. */
  openWindow(): void;
  /** Stop file watchers once a quit is under way. */
  stopWatching(): void;
  /** Ask Electron to quit, which raises `quitRequested`. */
  quit(): void;
  after: After;
  /** Run `fn` in a later macrotask. */
  soon(fn: () => void): void;
  log(...parts: unknown[]): void;
}

interface OpenPrompt {
  mode: ClosePromptMode;
  id: string;
  stopAckTimer(): void;
}

function hasWork(counts: ClosePromptCounts): boolean {
  return counts.remote > 0 || counts.transfers > 0 || counts.editedFiles > 0;
}

export class CloseAndQuit {
  private window: GuardedWindow | null = null;
  /** The in-app prompt. One at a time: Quit replaces Close, and Close never replaces Quit. */
  private prompt: OpenPrompt | null = null;
  private nativePromptOpen = false;
  private closeConfirmed = false;
  private quitConfirmed = false;
  /** Set once quit cleanup starts. Never cleared: the process is on its way out. */
  private quitting = false;
  /** Set only after quit cleanup finished, so the final quit request may pass. */
  private exitReady = false;
  private quitPass: Promise<void> | null = null;
  private cleanupPass: Promise<CleanupResult> | null = null;
  private reopenPending = false;

  constructor(private readonly host: CloseAndQuitHost) {}

  windowOpened(window: GuardedWindow): void {
    this.window = window;
  }

  /**
   * One guard for ⌘W, Window → Close Window and the red traffic-light button.
   * Confirmation is skipped when the app is already quitting or the renderer
   * cannot answer; a dead renderer must never trap the window open.
   */
  windowClosing(event: HoldableEvent): void {
    if (this.quitting) return;
    if (this.host.closeQuits) {
      event.preventDefault();
      // Later, so the quit does not start inside the close it replaces.
      this.host.soon(() => this.host.quit());
      return;
    }
    if (this.closeConfirmed || !this.window?.canAnswer()) return;
    const counts = this.host.work.counts();
    if (!hasWork(counts)) return;
    event.preventDefault();
    // Quit stays dominant: a close request while the quit prompt is pending is
    // ignored, so its acknowledgement cannot be orphaned by Cancel.
    if (this.prompt?.mode !== "quit") this.openPrompt("close", this.window, counts);
  }

  windowClosed(): void {
    this.window = null;
    this.closeConfirmed = false;
    this.clearPrompt();
    if (!this.quitting) void this.cleanUp("close");
  }

  /**
   * A native quit request. Cleanup always holds Electron open, so a second ⌘Q
   * during a slow staging removal only waits instead of letting the process
   * exit before `.crane-part` files are gone.
   */
  quitRequested(event: HoldableEvent): void {
    if (this.exitReady) return;
    event.preventDefault();
    if (this.quitting) return;
    if (!this.quitConfirmed && this.window?.canAnswer()) {
      const counts = this.host.work.counts();
      if (hasWork(counts)) {
        if (this.prompt?.mode === "quit") return;
        this.window.bringForward();
        this.openPrompt("quit", this.window, counts);
        return;
      }
    }
    this.host.stopWatching();
    void this.quitAfterCleanup();
  }

  /** Electron is exiting; nothing may prompt any more. */
  exiting(): void {
    this.clearPrompt();
  }

  /**
   * The update installer is open and Crane has to quit. The update showed its
   * own countdown, so this never prompts: a second dialog would deadlock a
   * headless quit.
   */
  updateReady(): Promise<void> {
    return this.quitAfterCleanup();
  }

  /** The Dock icon was clicked. Quitting never reopens, and an open window already owns activation. */
  activated(): void {
    if (this.quitting || this.window) return;
    if (!this.cleanupPass) {
      this.host.openWindow();
      return;
    }
    if (this.reopenPending) return;
    // Do not rebuild a window until the old one's disconnect pass settles, or
    // the delayed disconnectAll would tear down the new window's sessions.
    this.reopenPending = true;
    void this.cleanupPass.finally(() => {
      this.reopenPending = false;
      if (!this.quitting && !this.window) this.host.openWindow();
    });
  }

  /** The renderer is showing the prompt, so the native one is not needed. */
  promptAcknowledged(requestId: string): void {
    if (this.prompt?.id === requestId) this.prompt.stopAckTimer();
  }

  promptCanceled(requestId: string): void {
    if (this.prompt?.id === requestId) this.clearPrompt();
  }

  /** The user confirmed the in-app prompt. An id from an older prompt is ignored. */
  promptConfirmed(mode: ClosePromptMode, requestId: string): void {
    if (this.prompt?.mode !== mode || this.prompt.id !== requestId) return;
    this.clearPrompt();
    this.confirm(mode, this.window);
  }

  private openPrompt(mode: ClosePromptMode, window: GuardedWindow, counts: ClosePromptCounts): void {
    const id = randomUUID();
    this.clearPrompt();
    window.sendPrompt(mode, { ...counts, requestId: id });
    const stopAckTimer = this.host.after(PROMPT_ACK_TIMEOUT_MS, () => void this.replaceWithNative(mode, id));
    this.prompt = { mode, id, stopAckTimer };
  }

  private clearPrompt(): void {
    this.prompt?.stopAckTimer();
    this.prompt = null;
  }

  /** The renderer never acknowledged: ask natively, or go ahead when nobody can answer. */
  private async replaceWithNative(mode: ClosePromptMode, id: string): Promise<void> {
    if (this.prompt?.id !== id) return;
    this.clearPrompt();
    if (this.nativePromptOpen) return;

    const window = this.window;
    const counts = this.host.work.counts();
    if (!hasWork(counts) || !window?.canAnswer()) {
      this.confirm(mode, window);
      return;
    }

    this.nativePromptOpen = true;
    window.bringForward();
    try {
      if (await window.askNative(closePromptCopy({ ...counts, mode }))) this.confirm(mode, window);
    } catch (err) {
      this.host.log("window close", `native prompt failed: ${(err as Error).message}`);
      this.confirm(mode, window);
    } finally {
      this.nativePromptOpen = false;
    }
  }

  private confirm(mode: ClosePromptMode, window: GuardedWindow | null): void {
    this.host.work.seal();
    if (mode === "close") {
      this.closeConfirmed = true;
      window?.close();
    } else {
      this.quitConfirmed = true;
      this.host.quit();
    }
  }

  /** Clean up, then quit. Concurrent callers share one pass. */
  private quitAfterCleanup(): Promise<void> {
    this.quitPass ??= this.runQuit().finally(() => {
      this.quitPass = null;
    });
    return this.quitPass;
  }

  private async runQuit(): Promise<void> {
    // Mark the quit before cleanup: a window close during a slow staging
    // removal must not open a confirmation.
    this.quitting = true;
    this.exitReady = false;
    this.clearPrompt();
    try {
      const { timedOut, remaining } = await this.cleanUp("quit");
      if (timedOut) this.host.log("quit", `${remaining} transfer(s) still cleaning up after the timeout`);
    } catch (err) {
      this.host.log("quit", `transfer cleanup failed: ${(err as Error).message}`);
    }
    // Only this final request may pass. Everything else is held.
    this.exitReady = true;
    // A cleanup that settles in microtasks gets here inside the cancelled
    // before-quit emit; Electron then resets its quitting state as the emit
    // unwinds and the nested quit becomes a plain window close. Defer the final
    // request a macrotask so that emit has fully returned first.
    this.host.soon(() => this.host.quit());
  }

  /**
   * Stop transfers, recover edits, close terminals and disconnect every server.
   * Closing the window cancels transfers as it always has. Quit instead suspends
   * the ones recorded for recovery: their streams stop and settle before any
   * session disconnects, their record is saved as suspended, and only then is
   * their staging removed (bounded by the queue's shutdown timeout). Transfers
   * that cannot be recovered are cancelled and cleaned up as before. A quit that
   * arrives while a window-close pass runs shares that pass.
   */
  private cleanUp(mode: ClosePromptMode): Promise<CleanupResult> {
    const { work, log, after } = this.host;
    // Seal both queues before any cleanup await: a save debounce or transfer
    // enqueue racing the confirmation must not start work during the pass.
    work.seal();
    this.cleanupPass ??= runCleanup(
      {
        shutdownTransfers: async () => {
          if (mode === "close") return work.cancelTransfers();
          const result = await work.suspendTransfers();
          if (result.suspended > 0) log("quit", `${result.suspended} transfer(s) kept for the next launch`);
          return result;
        },
        closeTerminals: () => work.closeTerminals(),
        pendingEdits: () => work.counts().editedFiles,
        closeEdits: () => work.closeEdits(),
        disconnectAll: () => work.disconnectAll(),
        log,
      },
      CLEANUP_TIMEOUT_MS,
      after,
    ).finally(() => {
      this.cleanupPass = null;
      // A window close leaves the process alive. Reopen the queues only after
      // cleanup settled, when no old disconnect pass can tear down new work.
      // Quit keeps both sealed until the process exits.
      if (!this.quitting) work.unseal();
    });
    return this.cleanupPass;
  }
}
