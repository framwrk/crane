import { CHANGELOG, kindLabel } from "@/lib/changelog";
import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { findRelease, releasesBetween } from "@shared/changelog/changelog.utils";
import { openSettingsTab, setWhatsNew, useAppState, whatsNewDialog } from "@/store/pane.store";
import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { ChangeText } from "./ReleaseNotes";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import appIcon from "@renderer/assets/crane-icon.png";

const HIGHLIGHT_LIMIT = 3;

/**
 * Shown once, at the first launch after Crane updates. Notes come from the
 * bundled CHANGELOG.md, so they match the installed build and need no network.
 */
export function WhatsNewSheet(): React.JSX.Element | null {
  const { whatsNew } = useAppState();
  const asked = useRef(false);

  useEffect(() => {
    if (asked.current) return;
    asked.current = true;
    void window.crane.app
      .whatsNewPending()
      .then((pending) => {
        if (pending === null) return;
        // A build without its own changelog section has nothing to show.
        if (findRelease(CHANGELOG, pending.version) === null) void window.crane.app.whatsNewSeen();
        else setWhatsNew(pending);
      })
      .catch(() => undefined);
  }, []);

  if (whatsNew === null) return null;
  const release = findRelease(CHANGELOG, whatsNew.version);
  if (release === null) return null;

  const highlights = release.sections
    .flatMap((section) => section.items.map((text) => ({ kind: section.kind, text })))
    .slice(0, HIGHLIGHT_LIMIT);
  const total = release.sections.reduce((count, section) => count + section.items.length, 0);
  const skipped =
    whatsNew.previousVersion === null ? 0 : releasesBetween(CHANGELOG, whatsNew.previousVersion, whatsNew.version).length - 1;

  const dismiss = (): void => {
    setWhatsNew(null);
    void window.crane.app.whatsNewSeen();
  };

  const seeAll = (): void => {
    dismiss();
    openSettingsTab("whats-new");
  };

  return (
    <ModalDialog
      dialog={whatsNewDialog}
      onOpenChange={(open) => !open && dismiss()}
    >
      <DialogContent
        className="sm:max-w-[400px]"
        showCloseButton={false}
      >
        <DialogHeader className="items-center text-center">
          <img
            src={appIcon}
            alt=""
            className="size-14 rounded-[13px] shadow-[0_4px_12px_rgba(0,0,0,0.18)]"
          />
          <DialogTitle className="mt-1">Crane updated to {release.version}</DialogTitle>
          <DialogDescription>
            {whatsNew.previousVersion === null
              ? "Here’s what’s new in this version."
              : `You were on ${whatsNew.previousVersion}. Here’s what’s new.`}
          </DialogDescription>
        </DialogHeader>
        <ul className="flex flex-col gap-2 rounded-[10px] bg-[var(--settings-card)] p-3 shadow-[var(--settings-card-edge)]">
          {highlights.map((item, index) => (
            <li
              key={index}
              className="flex flex-col gap-0.5"
            >
              {highlights[index - 1]?.kind !== item.kind && (
                <span className="text-text-secondary text-[11px] leading-4 font-semibold tracking-[0.04em] uppercase">
                  {kindLabel(item.kind)}
                </span>
              )}
              <span className="text-foreground text-[13px] leading-[18px] text-pretty">
                <ChangeText text={item.text} />
              </span>
            </li>
          ))}
        </ul>
        {(total > highlights.length || skipped > 0) && (
          <p className="text-text-secondary -mt-1 text-center text-[12px] leading-4">
            {[
              total > highlights.length ? `${total - highlights.length} more in this version.` : null,
              skipped > 0 ? `Also includes ${skipped} earlier ${skipped === 1 ? "version" : "versions"}.` : null,
            ]
              .filter((part) => part !== null)
              .join(" ")}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={seeAll}
          >
            See All Changes
          </Button>
          <Button
            variant="default"
            size="sm"
            autoFocus
            onClick={dismiss}
          >
            Continue
          </Button>
        </div>
      </DialogContent>
    </ModalDialog>
  );
}
