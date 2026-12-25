import { type ConnectionAdapter, type ConnectionContext, notConnected } from "../sftp/connection-adapter";
import { type SmbConnection, isConnectivityError, normalizePath, openSmbConnection } from "./smb-client";
import type { ConnectProfile } from "@shared/sftp/sftp.types";

export class SmbConnectionAdapter implements ConnectionAdapter {
  private smb: SmbConnection | null = null;

  constructor(
    private profile: ConnectProfile,
    private context: ConnectionContext,
  ) {}

  async open(): Promise<void> {
    this.smb = await openSmbConnection(this.profile);
    this.smb.onClose(() => this.context.onDrop());
  }

  close(): void {
    this.smb?.close();
    this.smb = null;
  }

  async initialPath(): Promise<string> {
    const smb = this.smb;
    if (!smb) throw new Error("No SMB connection");
    const want = this.profile.remotePath?.trim();
    if (!want) return "/";
    const path = normalizePath(want);
    const stats = await smb.run((client) => client.stat(smb.path(path))).catch(() => null);
    return stats?.isDirectory ? path : "/";
  }

  isDrop(err: unknown): boolean {
    return isConnectivityError(err);
  }

  current(): SmbConnection {
    if (!this.smb || this.smb.closed) throw notConnected();
    return this.smb;
  }
}
