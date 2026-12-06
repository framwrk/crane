import { formatBytes } from "./format.utils";

/** Formats a transfer duration the way the panel chrome does. */
export function formatTransferDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds === 0 ? `${minutes} m` : `${minutes} m ${seconds} s`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} m`;
}

export function formatTransferSize(bytes: number): string {
  return bytes > 0 ? formatBytes(bytes) : "0 B";
}

export function transferPercentOf(done: number, total: number): number {
  return total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : 0;
}

export interface CollapsedTransferProgressInput {
  activeCount: number;
  activeItems: number;
  activePct: number;
  activeEtaMs: number | null;
  completedCount: number;
  completedBytes: number;
  completedElapsedMs: number;
  failedCount: number;
  failedDoneBytes: number;
  failedTotalBytes: number;
  finishedCount: number;
}

/**
 * The collapsed card's visual fill and spoken summary. The percentage in the
 * failed summary is the same value exposed by aria-valuenow, so the palette
 * fill and the screen-reader value cannot disagree.
 */
export function collapsedTransferProgress(input: CollapsedTransferProgressInput): { pct: number; summary: string } {
  const failedPct = transferPercentOf(input.failedDoneBytes, input.failedTotalBytes);
  const pct = input.activeCount > 0 ? input.activePct : input.failedCount > 0 ? failedPct : input.completedCount > 0 ? 100 : 0;
  const summary =
    input.activeCount > 0
      ? `${input.activeItems} item${input.activeItems === 1 ? "" : "s"} · ${input.activePct}% · ${
          input.activeEtaMs === null ? "estimating" : `${formatTransferDuration(input.activeEtaMs)} left`
        }`
      : input.failedCount > 0
        ? `${input.completedCount} done · ${input.failedCount} failed · ${failedPct}%`
        : input.completedCount > 0
          ? `${input.completedCount} done · ${formatTransferSize(input.completedBytes)} in ${formatTransferDuration(Math.max(1000, input.completedElapsedMs))}`
          : `${input.finishedCount} finished`;
  return { pct, summary };
}
