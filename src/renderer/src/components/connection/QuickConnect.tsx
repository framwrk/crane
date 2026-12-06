import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { closeQuickConnect, useAppState } from "@/store/pane.store";
import { ConnectForm } from "./ConnectForm";

/**
 * Opens over the workspace from Connect to Server, Command-K, or a favorite
 * that needs credentials. The current session remains visible until replaced.
 */
export function ConnectDialog(): React.JSX.Element {
  const app = useAppState();
  const prefill = app.quickConnectPrefill;

  return (
    <Dialog
      open={app.quickConnectOpen}
      onOpenChange={(open) => {
        if (!open) closeQuickConnect();
      }}
    >
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto p-5 sm:max-w-[480px]">
        <DialogHeader className="gap-0.5 pr-8">
          <DialogTitle className="text-[15px] font-semibold tracking-[-0.01em]">Connect to Server</DialogTitle>
          <DialogDescription className="text-text-secondary text-[12px] leading-4">
            SFTP, SCP, FTP, FTPS, SMB, WebDAV or S3
          </DialogDescription>
        </DialogHeader>
        <ConnectForm
          key={prefill?.id ?? "new"}
          editing={null}
          prefill={prefill}
          defaultConcurrency={app.defaultConcurrency}
          defaultKeepaliveSeconds={app.defaultKeepaliveSeconds}
          autoFocus
          onClose={closeQuickConnect}
          targetPane={app.quickConnectPane}
        />
      </DialogContent>
    </Dialog>
  );
}
