import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { type Toast, dismissToast, useAppState } from "@/store/pane.store";
import { RecoveredEditsNotice } from "@/components/feedback/RecoveredEditsNotice";
import type { TransferPanelSide } from "@shared/prefs/prefs.types";
import { cn } from "@/lib/utils";
import { usePreferences } from "@/store/preferences.store";

const TOAST_BOTTOM = "min(calc(0.75rem + var(--transfer-panel-clearance, 2rem)), calc(100% - 3.5rem - 10rem))";

export function ToastsView({
  side,
  toasts,
  notice,
}: {
  side: TransferPanelSide;
  toasts: Toast[];
  notice: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      className={cn(
        "pointer-events-none absolute z-50 flex w-80 max-w-[calc(100%-1.5rem)] flex-col transition-[bottom] duration-[240ms] motion-reduce:transition-none",
        side === "left" ? "left-3" : "right-5",
      )}
      style={{ bottom: TOAST_BOTTOM, maxHeight: `calc(100% - ${TOAST_BOTTOM} - 3.5rem)` }}
    >
      {/* Keep the column and its gaps click-through; the cards themselves take
          pointer events, so a wheel over a card still scrolls this area. */}
      <div className="pointer-events-none flex min-h-0 flex-col gap-2 overflow-y-auto">
        {notice}
        {/* The live region stays mounted so screen readers announce toasts as they arrive. */}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="false"
          className="flex flex-col gap-2"
        >
          {toasts.map((t, index) => (
            <div
              key={t.id}
              className={cn(
                "bg-popover flex items-start gap-2 rounded-lg border p-3 text-sm shadow-lg",
                t.exiting &&
                  "animate-out fade-out-0 zoom-out-95 slide-out-to-bottom-1 fill-mode-both ease-entrance pointer-events-none duration-[145ms]",
                !t.exiting &&
                  "animate-in fade-in zoom-in-95 slide-in-from-bottom-1 fill-mode-both ease-entrance pointer-events-auto duration-[180ms]",
                t.kind === "error" ? "border-destructive/40" : "border-border",
              )}
              style={{ animationDelay: t.exiting ? undefined : `${Math.min(index, 12) * 30}ms` }}
            >
              {t.kind === "error" ? (
                <AlertCircle className="text-destructive mt-0.5 size-4 shrink-0" />
              ) : t.kind === "success" ? (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-green-600 dark:text-green-400" />
              ) : (
                <Info className="text-muted-foreground mt-0.5 size-4 shrink-0" />
              )}
              <span className="min-w-0 flex-1 wrap-break-word">{t.message}</span>
              <button
                className="hover:bg-accent shrink-0 rounded p-0.5 transition-colors duration-[140ms]"
                onClick={() => dismissToast(t.id)}
                aria-label="Dismiss"
              >
                <X className="size-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function Toasts(): React.JSX.Element {
  const { toasts } = useAppState();
  const { transferPanelSide } = usePreferences();
  return (
    <ToastsView
      side={transferPanelSide}
      toasts={toasts}
      notice={<RecoveredEditsNotice />}
    />
  );
}
