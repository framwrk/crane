import { DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { closeQuickConnect, connectDialog, useAppState } from "@/store/pane.store";
import { Button } from "@/components/ui/button";
import { ConnectForm } from "./ConnectForm";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ModalDialog } from "@/components/feedback/ModalDialog";
import { XIcon } from "lucide-react";
import { usePreferences } from "@/store/preferences.store";

/**
 * Opens over the workspace from Connect to Server, Command-K, or a favorite
 * that needs credentials. The current session remains visible until replaced.
 */
export function ConnectDialog(): React.JSX.Element {
  const app = useAppState();
  const prefs = usePreferences();
  const prefill = app.quickConnectPrefill;

  return (
    <ModalDialog
      dialog={connectDialog}
      onOpenChange={(open) => {
        if (!open) closeQuickConnect();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[85vh] gap-4 overflow-y-auto p-5 sm:max-w-[480px]"
      >
        <DialogHeader className="gap-0.5 pr-8">
          <DialogTitle className="text-[15px] leading-5 font-semibold tracking-[-0.01em]">Connect to Server</DialogTitle>
          <DialogDescription className="text-text-secondary text-[12px] leading-4">
            SFTP, SCP, FTP, FTPS, SMB, WebDAV or S3
          </DialogDescription>
        </DialogHeader>
        <ConnectForm
          key={prefill?.id ?? "new"}
          editing={null}
          prefill={prefill}
          defaultConcurrency={prefs.defaultConcurrency}
          defaultKeepaliveSeconds={prefs.defaultKeepaliveSeconds}
          autoFocus
          onClose={closeQuickConnect}
          targetPane={app.quickConnectPane}
        />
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
