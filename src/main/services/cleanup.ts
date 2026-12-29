export interface CleanupSteps {
  shutdownTransfers(): Promise<{ timedOut: boolean; remaining: number }>;
  closeTerminals(): void;
  pendingEdits(): number;
  closeEdits(): Promise<unknown>;
  disconnectAll(): void;
  log(...parts: unknown[]): void;
}

export interface CleanupResult {
  timedOut: boolean;
  remaining: number;
  editsTimedOut: boolean;
}

export const CLEANUP_TIMEOUT_MS = 15_000;

/** Run `fn` after `ms`; returns a cancel function. */
export type After = (ms: number, fn: () => void) => () => void;

/** The real timer. It never keeps the process alive on its own. */
export const afterDelay: After = (ms, fn) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number, after: After): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        cancel = after(timeoutMs, () => resolve(false));
      }),
    ]);
  } finally {
    cancel?.();
  }
}

/**
 * Run the full shutdown, but never let a hung edit close trap Quit. Edit
 * closes start alongside transfer cancellation so a save debounce cannot
 * begin an upload while transfers are still being cancelled. Both share the
 * same total budget; disconnect still runs after the wait.
 */
export async function runCleanup(
  steps: CleanupSteps,
  budgetMs = CLEANUP_TIMEOUT_MS,
  after: After = afterDelay,
): Promise<CleanupResult> {
  const startedAt = Date.now();
  const pendingEdits = steps.pendingEdits();
  const closingEdits = steps.closeEdits();
  const editBudget = Math.max(0, budgetMs - (Date.now() - startedAt));
  const transfersPromise = steps.shutdownTransfers();
  steps.closeTerminals();

  const [transfers, editsFinished] = await Promise.all([transfersPromise, settlesWithin(closingEdits, editBudget, after)]);
  if (!editsFinished) {
    steps.log(
      "window close",
      `cleanup hit ${budgetMs} ms; ${pendingEdits} edited file(s) still closing, the launch pass will settle their folders`,
    );
    // The late close keeps running after this returns. On a window close the
    // app stays alive and it usually finishes; on Quit the folder stays on disk
    // and the next launch classifies it from its content.
    void closingEdits.catch((err) => steps.log("window close", `late edit close failed: ${(err as Error).message}`));
  }

  steps.disconnectAll();
  if (transfers.timedOut) {
    steps.log("window close", `${transfers.remaining} transfer(s) still cleaning up after the timeout`);
  }
  return { ...transfers, editsTimedOut: !editsFinished };
}
