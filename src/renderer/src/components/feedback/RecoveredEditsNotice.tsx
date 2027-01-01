import { pushToast, setRecoveredEditsNotice, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { HardDriveDownload } from "lucide-react";
import type { RecoveredEditsNotice as RecoveredEditsNoticeData } from "@shared/edit/edit.types";
import { platform } from "@shared/platform/platform.utils";
import { recoveredEditsMessage } from "@/lib/recovered-edits.utils";

interface RecoveredEditsNoticeViewProps {
  notice: RecoveredEditsNoticeData | null;
  onReveal: () => void;
  onDismiss: () => void;
}

/**
 * Persistent notice for edited files kept when an editor save did not finish
 * uploading. The live region stays mounted so screen readers announce the
 * message when it appears. Dismiss marks exactly the IDs shown as seen.
 */
export function RecoveredEditsNoticeView({ notice, onReveal, onDismiss }: RecoveredEditsNoticeViewProps): React.JSX.Element {
  return (
    <>
      <p
        role="status"
        aria-live="polite"
        className="sr-only"
      >
        {notice ? recoveredEditsMessage(notice.count) : ""}
      </p>
      {notice && (
        <div className="bg-popover pointer-events-auto flex items-start gap-2 rounded-lg border p-3 text-sm shadow-lg">
          <HardDriveDownload className="text-muted-foreground mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p
              aria-hidden="true"
              className="wrap-break-word"
            >
              {recoveredEditsMessage(notice.count)}
            </p>
            <div className="mt-2 flex gap-2">
              <Button
                variant="outline"
                size="xs"
                onClick={onReveal}
              >
                {platform.reveal}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                onClick={onDismiss}
              >
                Dismiss
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export function RecoveredEditsNotice(): React.JSX.Element {
  const { recoveredEditsNotice: notice } = useAppState();

  const reveal = (): void => {
    void window.crane.edit.revealRecovered().catch((err) => pushToast((err as Error).message));
  };

  const dismiss = (): void => {
    if (!notice) return;
    void window.crane.edit
      .dismissRecovered(notice.ids)
      .then(() => window.crane.edit.recoveredNotice())
      .then((next) => setRecoveredEditsNotice(next))
      .catch((err) => pushToast((err as Error).message));
  };

  return (
    <RecoveredEditsNoticeView
      notice={notice}
      onReveal={reveal}
      onDismiss={dismiss}
    />
  );
}
