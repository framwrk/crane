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

async function settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Run the full shutdown in order, but never let a hung edit recovery trap
 * Quit. The edit wait uses whatever remains of the total budget; disconnect
 * still runs after the wait.
 */
export async function runCleanup(steps: CleanupSteps, budgetMs = CLEANUP_TIMEOUT_MS): Promise<CleanupResult> {
  const startedAt = Date.now();
  const transfers = await steps.shutdownTransfers();
  steps.closeTerminals();

  const pendingEdits = steps.pendingEdits();
  const closingEdits = steps.closeEdits();
  const editBudget = Math.max(0, budgetMs - (Date.now() - startedAt));
  const editsFinished = await settlesWithin(closingEdits, editBudget);
  if (!editsFinished) {
    steps.log(
      "window close",
      `cleanup hit ${budgetMs} ms; ${pendingEdits} edited file(s) still recovering, temp copies may remain`,
    );
    void closingEdits.catch((err) => steps.log("window close", `late edit recovery failed: ${(err as Error).message}`));
  }

  steps.disconnectAll();
  if (transfers.timedOut) {
    steps.log("window close", `${transfers.remaining} transfer(s) still cleaning up after the timeout`);
  }
  return { ...transfers, editsTimedOut: !editsFinished };
}
