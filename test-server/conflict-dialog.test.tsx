import type { ConflictPrompt, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { afterEach, expect, test } from "bun:test";
import { ConflictDialogBody } from "../src/renderer/src/components/transfer/ConflictDialog";
import { conflictPromptKey } from "../src/renderer/src/lib/transfer-summary.utils";
import { renderToStaticMarkup } from "react-dom/server";

function prompt(jobId: string, relPath: string, remaining = 2): ConflictPrompt {
  return {
    jobId,
    relPath,
    source: { size: 100, mtimeMs: 1_700_000_000_000 },
    dest: { size: 50, mtimeMs: 1_699_000_000_000 },
    remaining,
  };
}

test("conflictPromptKey changes whenever jobId or relPath changes", () => {
  const a1 = prompt("job-1", "a.txt");
  const a2 = prompt("job-1", "b.txt");
  const b1 = prompt("job-2", "a.txt");

  expect(conflictPromptKey(a1)).not.toBe(conflictPromptKey(a2));
  expect(conflictPromptKey(a1)).not.toBe(conflictPromptKey(b1));
  expect(conflictPromptKey(a2)).not.toBe(conflictPromptKey(b1));
});

test("ConflictDialogBody opens with apply-to-all unchecked for a new prompt", () => {
  const markup = renderToStaticMarkup(
    <ConflictDialogBody
      prompt={prompt("job-2", "report.txt", 3)}
      onAnswer={() => {}}
    />,
  );

  expect(markup).toContain("Apply to all 3 remaining conflicts");
  expect(markup).toContain('type="checkbox"');
  expect(markup).not.toContain("checked");
});

const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.window = originalWindow;
});

test("canceling a job clears its pending conflict prompt", async () => {
  let conflictListener: ((p: ConflictPrompt) => void) | null = null;
  globalThis.window = {
    crane: {
      transfer: {
        onUpdate: () => () => {},
        onConflict: (fn: (p: ConflictPrompt) => void) => {
          conflictListener = fn;
          return () => {};
        },
        snapshots: async () => [],
        resolveConflict: async () => {},
      },
    },
  } as unknown as Window & typeof globalThis;

  const { getConflictPrompts, handleTransferUpdate, initTransferEvents } =
    await import("../src/renderer/src/store/transfer.store");
  initTransferEvents();

  const p1 = prompt("job-cancel-test", "file.txt", 2);
  if (conflictListener) {
    (conflictListener as (p: ConflictPrompt) => void)(p1);
    expect(getConflictPrompts().some((p) => p.jobId === "job-cancel-test")).toBe(true);

    const canceled: TransferJobSnapshot = {
      id: "job-cancel-test",
      state: "canceled",
      direction: "copy",
      autoPaused: false,
      label: "file.txt",
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
      to: { kind: "local" },
      destDir: "/tmp/dst",
      totalFiles: 1,
      doneFiles: 0,
      skippedFiles: 0,
      skippedSymlinks: 0,
      totalBytes: 100,
      doneBytes: 0,
      bytesPerSec: 0,
      speedStats: { averageBytesPerSec: 0, medianBytesPerSec: 0, recentAverageBytesPerSec: 0, recentMedianBytesPerSec: 0 },
      speedHistory: [],
      currentFiles: [],
      errors: [],
      items: [],
    };
    handleTransferUpdate(canceled);
    expect(getConflictPrompts().some((p) => p.jobId === "job-cancel-test")).toBe(false);
  }
});
