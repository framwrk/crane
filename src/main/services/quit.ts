/**
 * Quit coordination for the main process. Streams abort when the process
 * exits, so an active transfer's `finally` staging cleanup never runs and its
 * `.crane-part` files are left on the destination. Every quit path cancels
 * transfers and waits (bounded) for that cleanup before Electron quits.
 */
import { app } from "electron";
import { log } from "./logger";

type QuitCleanup = () => Promise<{ timedOut: boolean; remaining: number }>;
type QuitBypass = () => void;

let cleanup: QuitCleanup | null = null;
let bypass: QuitBypass | null = null;
let pending: Promise<void> | null = null;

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

/**
 * Cancel active work, wait for its cleanup, then quit. The update auto-quit
 * calls this directly; `before-quit` calls it once the quit is held. Concurrent
 * callers share one cleanup pass.
 */
export function quitAfterTransfers(): Promise<void> {
  pending ??= run().finally(() => {
    pending = null;
  });
  return pending;
}

async function run(): Promise<void> {
  // Mark the quit as confirmed before cleanup: a window close during a slow
  // staging removal must not open the confirmation this path bypasses.
  bypass?.();
  if (cleanup) {
    try {
      const { timedOut, remaining } = await cleanup();
      if (timedOut) log("quit", `${remaining} transfer(s) still cleaning up after the timeout`);
    } catch (err) {
      log("quit", `transfer cleanup failed: ${(err as Error).message}`);
    }
  }
  app.quit();
}
