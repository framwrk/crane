export const TOAST_CLEARANCE_VAR = "--transfer-panel-clearance";

/** Toasts and the recovery notice share the panel's corner on either side. */
export function toastsClearTransferPanel(jobCount: number): boolean {
  return jobCount > 0;
}
