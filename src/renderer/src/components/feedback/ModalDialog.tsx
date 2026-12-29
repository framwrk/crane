import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import type { ModalDeclaration } from "@/store/modal.store";
import { useSyncExternalStore } from "react";

type ModalDialogProps = Omit<DialogPrimitive.Root.Props, "open" | "defaultOpen" | "modal"> & {
  /** From defineDialog, in the store that opens this dialog. */
  dialog: ModalDeclaration;
};

/**
 * The root of every modal dialog. It opens only through its store's
 * declaration, so file shortcuts always idle behind it.
 */
export function ModalDialog({ dialog, ...props }: ModalDialogProps): React.JSX.Element {
  const open = useSyncExternalStore(dialog.subscribe, dialog.isOpen);
  return (
    // eslint-disable-next-line no-restricted-syntax -- the one place a dialog root is allowed
    <DialogPrimitive.Root
      {...props}
      open={open}
    />
  );
}
