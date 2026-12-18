/**
 * Quit coordination for the main process. Streams abort when the process
 * exits, so an active transfer's `finally` staging cleanup never runs and its
 * `.crane-part` files are left on the destination. Every quit path stops
 * transfers and waits (bounded) for that cleanup before Electron quits:
 * transfers recorded for recovery are suspended (their state saved before their
 * staging is removed) and the rest are cancelled. Repeated quit requests share
 * one pass, and a second pass finds nothing left to stop.
 */
import { app } from "electron";
import { log } from "./logger";

type QuitCleanup = () => Promise<{ timedOut: boolean; remaining: number }>;
type QuitBypass = () => void;

export type QuitAction = "allow" | "prompt" | "wait" | "start";

let cleanup: QuitCleanup | null = null;
let bypass: QuitBypass | null = null;
let pending: Promise<void> | null = null;
let exitReady = false;

/** Wired once at startup, after the transfer queue and sessions exist. */
export function setQuitCleanup(fn: QuitCleanup): void {
  cleanup = fn;
}

/**
 * Mark the quit as already confirmed. Used by the update auto-quit, which has
 * its own countdown; `before-quit` must not ask again and deadlock it.
 */
export function setQuitBypass(fn: QuitBypass): void {
  bypass = fn;
}

/** True only after cleanup has finished; the final app.quit may pass. */
export function isQuitExitReady(): boolean {
  return exitReady;
}

/**
 * Decide what a native quit request does. Cleanup always holds Electron open,
 * so a second ⌘Q during a slow staging removal only waits instead of letting
 * the process exit before `.crane-part` files are gone.
 */
export function quitAction(input: {
  exitReady: boolean;
  cleanupStarted: boolean;
  quitConfirmed: boolean;
  hasWork: boolean;
  canPrompt: boolean;
}): QuitAction {
  if (input.exitReady) return "allow";
  if (input.cleanupStarted) return "wait";
  if (!input.quitConfirmed && input.hasWork && input.canPrompt) return "prompt";
  return "start";
}

/**
 * Stop active work, wait for its cleanup, then quit. The update auto-quit
 * calls this directly; `before-quit` calls it once the quit is held. Concurrent
 * callers share one cleanup pass.
 */
export function quitAfterTransfers(): Promise<void> {
  if (!pending) {
    exitReady = false;
    pending = run().finally(() => {
      pending = null;
    });
  }
  return pending;
}

async function run(): Promise<void> {
  // Mark the quit as confirmed before cleanup: a window close during a slow
  // staging removal must not open the confirmation this path bypasses.
  try {
    bypass?.();
  } catch (err) {
    log("quit", `quit bypass failed: ${(err as Error).message}`);
  }
  if (cleanup) {
    try {
      const { timedOut, remaining } = await cleanup();
      if (timedOut) log("quit", `${remaining} transfer(s) still cleaning up after the timeout`);
    } catch (err) {
      log("quit", `transfer cleanup failed: ${(err as Error).message}`);
    }
  }
  // Only this final request may pass before-quit. Everything else is held.
  exitReady = true;
  // A cleanup that settles in microtasks calls this inside the cancelled
  // before-quit emit; Electron then resets its quitting state as the emit
  // unwinds and the nested quit becomes a plain window close. Defer the final
  // request a macrotask so that emit has fully returned first.
  setImmediate(() => app.quit());
}
