import { HardDriveDownload, X } from "lucide-react";
import { pushToast, setRecoveredEditsNotice, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { recoveredEditsMessage } from "@/lib/recovered-edits.utils";

/**
 * Persistent notice for recovery copies kept when an editor save did not finish
 * uploading. Dismiss marks exactly the IDs shown as seen.
 */
export function RecoveredEditsNotice(): React.JSX.Element | null {
  const { recoveredEditsNotice: notice } = useAppState();
  if (!notice) return null;

  const reveal = (): void => {
    void window.crane.edit.revealRecovered().catch((err) => pushToast((err as Error).message));
  };

  const dismiss = (): void => {
    void window.crane.edit
      .dismissRecovered(notice.ids)
      .then(() => setRecoveredEditsNotice(null))
      .catch((err) => pushToast((err as Error).message));
  };

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-popover fixed top-[60px] right-3 z-50 flex w-[360px] items-start gap-2 rounded-lg border p-3 text-sm shadow-lg"
    >
      <HardDriveDownload className="text-muted-foreground mt-0.5 size-4 shrink-0" />
      <div className="min-w-0 flex-1">
        <p className="wrap-break-word">{recoveredEditsMessage(notice.count)}</p>
        <div className="mt-2 flex gap-2">
          <Button
            variant="outline"
            size="xs"
            onClick={reveal}
          >
            Reveal in Finder
          </Button>
          <Button
            variant="ghost"
            size="xs"
            onClick={dismiss}
          >
            Dismiss
          </Button>
        </div>
      </div>
      <button
        className="hover:bg-accent shrink-0 rounded p-0.5 transition-colors duration-[140ms]"
        onClick={dismiss}
        aria-label="Dismiss"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
