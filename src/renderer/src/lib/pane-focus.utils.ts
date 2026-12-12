type PaneId = "left" | "right";

/** Return keyboard focus to the pane's file grid, once the files are rendered. */
export function focusPaneFiles(paneId: PaneId): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(`[data-pane="${paneId}"] [role="grid"]`)?.focus({ preventScroll: true });
  });
}

/** Return keyboard focus to the pane's shell, once the terminal is rendered. */
export function focusPaneTerminal(paneId: PaneId): void {
  if (typeof document === "undefined" || typeof requestAnimationFrame !== "function") return;
  requestAnimationFrame(() => {
    document.querySelector<HTMLElement>(`[data-pane="${paneId}"] .xterm-helper-textarea`)?.focus({ preventScroll: true });
  });
}
