import { type PaneId, getState, isModalOpen, pushToast, setComparisonDialog } from "./pane.store";
import { comparisonRequestForPane } from "../lib/comparison-review.utils";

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
