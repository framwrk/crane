import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cancelReplacePane, confirmReplacePane } from "@/store/local-pane.store";
import { replacePaneDialog, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { platform } from "@shared/platform/platform.utils";

/**
 * Ask before a Local pane replaces a connected server. Cancel is the default
 * so a reflexive ⇧⌘K then Return cannot drop a connection.
 */
export function ReplacePaneDialog(): React.JSX.Element | null {
  const { replacePanePrompt } = useAppState();
  if (!replacePanePrompt) return null;
  const location = replacePanePrompt.locationName
    ? `${replacePanePrompt.locationName} on ${platform.computer}`
    : `Home on ${platform.computer}`;

  return (
    <ModalDialog
      dialog={replacePaneDialog}
      onOpenChange={(open) => !open && cancelReplacePane()}
    >
      <DialogContent
        className="sm:max-w-sm"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">Disconnect from {replacePanePrompt.server}?</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4 text-sm">
          <DialogDescription>The pane opens {location} instead.</DialogDescription>
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              autoFocus
              onClick={cancelReplacePane}
            >
              Cancel
            </Button>
            <Button
              variant="default"
              size="sm"
              onClick={() => void confirmReplacePane()}
            >
              Disconnect
            </Button>
          </div>
        </div>
      </DialogContent>
    </ModalDialog>
  );
}
