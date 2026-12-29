import { type ComparisonDialogRequest, type PaneId, getState, pushToast, setComparisonDialog } from "./pane.store";
import { comparisonPanesMatch, comparisonRequestForPane } from "../lib/comparison-review.utils";
import { isModalOpen } from "./modal.store";

/** The dialog each comparison copy came from, so its row can offer Compare Again. */
const comparisonJobs = new Map<string, ComparisonDialogRequest>();

/** "Compare Folders…" for a pane: open the review dialog, or explain why not. */
export function requestComparePane(paneId: PaneId): void {
  if (isModalOpen()) return;
  const result = comparisonRequestForPane(paneId, getState());
  if ("reason" in result) {
    pushToast(result.reason, "info");
    return;
  }
  setComparisonDialog(result.request);
}

export function closeComparisonDialog(): void {
  setComparisonDialog(null);
}

/** Remember which folders and direction a queued comparison copy used. */
export function rememberComparisonJob(jobId: string, request: ComparisonDialogRequest, source: PaneId): void {
  comparisonJobs.set(jobId, { ...request, initialSource: source });
}

/**
 * Reopen Compare Folders for a finished comparison copy. A fresh comparison
 * is always started; when the panes have moved on, the panes decide instead.
 */
export function compareAgainForJob(jobId: string): void {
  if (isModalOpen()) return;
  const request = comparisonJobs.get(jobId);
  if (request && comparisonPanesMatch(request, getState())) {
    setComparisonDialog(request);
    return;
  }
  pushToast("The panes no longer show these folders. Open them again and choose Compare Folders… from a pane.", "info");
}
