import {
  collapsedProgressText,
  collapsedTransferProgress,
  formatTransferSize,
  formatTransferSizePair,
  transferPercentOf,
} from "../src/renderer/src/lib/transfer-summary.utils";
import { describe, expect, test } from "bun:test";

const base = {
  activeCount: 0,
  activeItems: 0,
  activePct: 0,
  activeEtaMs: null,
  completedCount: 0,
  completedBytes: 0,
  completedElapsedMs: 0,
  failedCount: 0,
  failedDoneBytes: 0,
  failedTotalBytes: 0,
  finishedCount: 0,
};

describe("collapsedTransferProgress", () => {
  test("includes the failed percentage in the visible and spoken summary", () => {
    const result = collapsedTransferProgress({
      ...base,
      completedCount: 0,
      failedCount: 1,
      failedDoneBytes: 23,
      failedTotalBytes: 100,
      finishedCount: 1,
    });
    expect(result.pct).toBe(23);
    expect(result.summary).toBe("0 done · 1 failed · 23%");
  });

  test("preserves counts when completed and failed jobs share the queue", () => {
    const result = collapsedTransferProgress({
      ...base,
      completedCount: 2,
      failedCount: 3,
      failedDoneBytes: 23,
      failedTotalBytes: 100,
      finishedCount: 5,
    });
    expect(result.pct).toBe(23);
    expect(result.summary).toBe("2 done · 3 failed · 23%");
  });

  test("keeps completed-only bars at 100%", () => {
    const result = collapsedTransferProgress({
      ...base,
      completedCount: 1,
      completedBytes: 300_000_000,
      completedElapsedMs: 9000,
      finishedCount: 1,
    });
    expect(result.pct).toBe(100);
    expect(result.summary).toBe("1 done · 300 MB in 9 s");
  });

  test("keeps the active summary unchanged", () => {
    const result = collapsedTransferProgress({
      ...base,
      activeCount: 1,
      activeItems: 2,
      activePct: 45,
      activeEtaMs: 60_000,
    });
    expect(result.pct).toBe(45);
    expect(result.summary).toBe("2 items · 45% · 1 m left");
  });

  test("speaks the percentage exactly once in every state", () => {
    const states = [
      { activeCount: 1, activeItems: 2, activePct: 45, activeEtaMs: 60_000 },
      { failedCount: 1, failedDoneBytes: 23, failedTotalBytes: 100, finishedCount: 1 },
      { completedCount: 1, completedBytes: 300_000_000, completedElapsedMs: 9000, finishedCount: 1 },
      { finishedCount: 1 },
    ];
    for (const state of states) {
      const { pct, summary } = collapsedTransferProgress({ ...base, ...state });
      const spoken = collapsedProgressText(pct, summary);
      expect(spoken.split(`${pct}%`).length - 1).toBe(1);
    }
  });
});

describe("transferPercentOf", () => {
  test("floors, caps, and handles an unknown total", () => {
    expect(transferPercentOf(23, 100)).toBe(23);
    expect(transferPercentOf(100, 100)).toBe(100);
    expect(transferPercentOf(101, 100)).toBe(100);
    expect(transferPercentOf(0, 0)).toBe(0);
  });
});

describe("formatTransferSize", () => {
  test("uses 0 B for zero and Finder formatting for positive sizes", () => {
    expect(formatTransferSize(0)).toBe("0 B");
    expect(formatTransferSize(4_300_000)).toBe("4.3 MB");
  });
});

describe("formatTransferSizePair", () => {
  test("drops the repeated unit and keeps a zero-value readable", () => {
    expect(formatTransferSizePair(126_000_000, 300_000_000)).toBe("126 of 300 MB");
    expect(formatTransferSizePair(0, 300_000_000)).toBe("0 of 300 MB");
    expect(formatTransferSizePair(1_500, 2_000_000)).toBe("2 KB of 2 MB");
  });
});
