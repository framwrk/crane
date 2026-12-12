import type { ConnectionProtocol } from "@shared/sftp/sftp.types";

/** Connection type chip shared by the remote pane header and its connecting placeholder. */
export function ProtocolBadge({ protocol }: { protocol: ConnectionProtocol }): React.JSX.Element {
  return (
    <span className="text-muted-foreground bg-fill rounded-[5px] px-[5px] py-px font-mono text-[10px] leading-3 font-semibold uppercase">
      {protocol.toUpperCase()}
    </span>
  );
}
