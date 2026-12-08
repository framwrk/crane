/**
 * Remembers the footer Settings button as the opener so closing the dialog can
 * return keyboard focus there. Other openers (menu, shortcut) leave it null.
 */
let opener: HTMLElement | null = null;

export function rememberSettingsOpener(element: HTMLElement | null): void {
  opener = element;
}

export function restoreSettingsOpener(): void {
  const target = opener;
  opener = null;
  if (!target?.isConnected) return;
  requestAnimationFrame(() => {
    if (target.isConnected) target.focus();
  });
}
