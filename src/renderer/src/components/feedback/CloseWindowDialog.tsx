import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { setClosePrompt, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { closePromptCopy } from "@/lib/close-window.utils";

/**
 * One guard for ⌘W, Window → Close Window, the red button, and ⌘Q. Cancel is
 * the default so a reflexive ⌘W cannot cancel transfers; Close/Quit is
 * destructive only when transfers would be cancelled.
 */
export function CloseWindowDialog(): React.JSX.Element | null {
  const { closePrompt } = useAppState();
  if (!closePrompt) return null;
  const copy = closePromptCopy(closePrompt);

  const confirm = (): void => {
    const mode = closePrompt.mode;
    setClosePrompt(null);
    if (mode === "quit") void window.crane.window.confirmQuit();
    else void window.crane.window.confirmClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => !open && setClosePrompt(null)}
    >
      <DialogContent
        className="sm:max-w-sm"
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4 text-sm">
          <DialogDescription>{copy.body}</DialogDescription>
          {copy.detail ? <DialogDescription>{copy.detail}</DialogDescription> : null}
          <div className="flex justify-end gap-2">
            <Button
              variant="outline"
              size="sm"
              autoFocus
              onClick={() => setClosePrompt(null)}
            >
              Cancel
            </Button>
            <Button
              variant={copy.destructive ? "destructive" : "default"}
              size="sm"
              style={copy.destructive ? { color: "var(--close-dialog-danger-text)" } : undefined}
              onClick={confirm}
            >
              {copy.confirm}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
