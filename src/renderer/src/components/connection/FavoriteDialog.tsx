import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { favoriteDialog, setAddingFavorite, setEditingFavorite, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { ConnectForm } from "./ConnectForm";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { XIcon } from "lucide-react";
import { cn } from "@renderer/lib/utils";
import { usePreferences } from "@/store/preferences.store";

/** Editing a saved favorite, and creating one from Settings → Favorites. */
export function FavoriteDialog(): React.JSX.Element {
  const app = useAppState();
  const prefs = usePreferences();
  const editing = app.editingFavorite;
  const adding = app.addingFavorite;
  const open = editing !== null || adding;

  function close(): void {
    setEditingFavorite(null);
    setAddingFavorite(false);
  }

  return (
    <ModalDialog
      dialog={favoriteDialog}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
    >
      {/* Base UI omits a nested dialog's own backdrop, which would leave the
          Settings modal sharp behind this form. Force one so Settings dims and
          blurs exactly like the app behind Settings does. */}
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          forceRender
          className={cn(
            "ease-entrance fixed inset-0 isolate z-50 transition-all duration-200 data-ending-style:opacity-0 data-ending-style:duration-[160ms] data-starting-style:opacity-0",
            app.settingsOpen
              ? "dialog-backdrop"
              : "bg-black/20 supports-backdrop-filter:backdrop-blur-[2px] supports-backdrop-filter:backdrop-saturate-75 dark:bg-black/35",
          )}
        />
      </DialogPrimitive.Portal>
      <DialogContent
        showCloseButton={false}
        className="max-h-[85vh] gap-4 overflow-y-auto p-5 sm:max-w-[480px]"
        finalFocus={
          // Base UI treats a function finalFocus as an explicit target even
          // when it returns true, which skips its "focus already moved
          // elsewhere" guard; pass the callback only while Settings can
          // receive the focus back, keeping the stock restore elsewhere.
          app.settingsOpen
            ? () => document.querySelector<HTMLElement>('[role=dialog] input[aria-label="Search settings"]') ?? true
            : true
        }
      >
        <DialogHeader className="gap-0.5 pr-8">
          <DialogTitle className="text-[15px] leading-5 font-semibold tracking-[-0.01em]">
            {editing ? "Edit Favorite" : "Add Favorite"}
          </DialogTitle>
          <DialogDescription className="text-text-secondary text-[12px] leading-4">
            {editing ? "SFTP, SCP, FTP, FTPS, SMB, WebDAV or S3" : "Crane tests the connection before saving it."}
          </DialogDescription>
        </DialogHeader>
        {/* Content unmounts when closed, so per-open state seeds correctly. */}
        {open && (
          <ConnectForm
            key={editing?.id ?? "new"}
            editing={editing}
            creating={adding}
            prefill={null}
            defaultConcurrency={prefs.defaultConcurrency}
            defaultKeepaliveSeconds={prefs.defaultKeepaliveSeconds}
            autoFocus
            onClose={close}
          />
        )}
        <DialogPrimitive.Close
          aria-label="Close"
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              className="absolute top-[18px] right-4"
            />
          }
        >
          <XIcon className="size-3.5" />
        </DialogPrimitive.Close>
      </DialogContent>
    </ModalDialog>
  );
}
