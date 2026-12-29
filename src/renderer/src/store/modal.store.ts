/**
 * A modal dialog, as its store declares it. It holds no state of its own: the
 * store's state is the only record of whether the dialog is open.
 */
export interface ModalDeclaration {
  isOpen: () => boolean;
  subscribe: (listener: () => void) => () => void;
}

const declared: ModalDeclaration[] = [];

/**
 * Declare a dialog beside the state that opens it. ModalDialog can only be
 * opened with a declaration, so every dialog on screen counts in isModalOpen.
 */
export function defineDialog(subscribe: ModalDeclaration["subscribe"], isOpen: () => boolean): ModalDeclaration {
  const dialog = { isOpen, subscribe };
  declared.push(dialog);
  return dialog;
}

/**
 * True while a dialog owns the interaction and file shortcuts must idle. Reads
 * the stores directly, so a dialog counts before it renders.
 */
export function isModalOpen(): boolean {
  return declared.some((dialog) => dialog.isOpen());
}
