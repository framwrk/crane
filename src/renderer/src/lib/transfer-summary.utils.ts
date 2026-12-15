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

/** "126 of 300 MB" when both values share a unit, otherwise both units. */
export function formatTransferSizePair(done: number, total: number): string {
  if (total <= 0) return formatTransferSize(done);
  const totalText = formatTransferSize(total);
  if (done <= 0) return `0 of ${totalText}`;
  const doneText = formatTransferSize(done);
  const doneUnit = doneText.slice(doneText.lastIndexOf(" ") + 1);
  const totalUnit = totalText.slice(totalText.lastIndexOf(" ") + 1);
  if (doneUnit !== totalUnit) return `${doneText} of ${totalText}`;
  return `${doneText.slice(0, doneText.length - doneUnit.length - 1)} of ${totalText}`;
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

/** Stable identity for one conflict prompt; remounting resets apply-to-all. */
export function conflictPromptKey(prompt: { jobId: string; relPath: string }): string {
  return `${prompt.jobId}\0${prompt.relPath}`;
}

/** Spoken value: prepend the percentage only when the summary omits it. */
export function collapsedProgressText(pct: number, summary: string): string {
  return summary.includes(`${pct}%`) ? summary : `${pct}% · ${summary}`;
}

function symlinkLabel(count: number): string {
  return `${count} symlink${count === 1 ? "" : "s"} skipped`;
}

/** File progress line: transferable files stay <= total, symlinks are noted separately. */
export function formatFileProgress(
  doneFiles: number,
  totalFiles: number,
  skippedFiles: number,
  skippedSymlinks: number,
): string {
  const parts = [`${doneFiles + skippedFiles} of ${totalFiles}`];
  if (skippedFiles > 0) parts.push(`${skippedFiles} skipped`);
  if (skippedSymlinks > 0) parts.push(symlinkLabel(skippedSymlinks));
  return parts.join(" · ");
}

/** Completed status copy, keeping skipped files and skipped symlinks distinct. */
export function formatCompletedDetail(skippedFiles: number, skippedSymlinks: number): { text: string; full: string } {
  const shortParts: string[] = [];
  const fullParts: string[] = [];
  if (skippedFiles > 0) {
    shortParts.push(`${skippedFiles} skipped`);
    fullParts.push(`${skippedFiles} skipped`);
  }
  if (skippedSymlinks > 0) {
    shortParts.push(symlinkLabel(skippedSymlinks));
    fullParts.push(symlinkLabel(skippedSymlinks));
  }
  if (shortParts.length === 0) return { text: "Completed", full: "Completed" };
  return {
    text: `Completed · ${shortParts.join(" · ")}`,
    full: `Completed with ${fullParts.join(" and ")}`,
  };
}
