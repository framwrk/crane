import { notConnected, poolSizeFor } from "../sftp/connection-adapter";
import { ScpConnection } from "./scp-client";
import { SshConnectionAdapter } from "../ssh/ssh-connection";
import { realpathScript } from "./scp-shell";

/** SCP: short-lived exec channels on the SSH connection, behind one gate. */
export class ScpConnectionAdapter extends SshConnectionAdapter {
  private scp: ScpConnection | null = null;

  protected async openChannels(): Promise<void> {
    this.scp = await ScpConnection.open(this.client, poolSizeFor(this.profile));
  }

  protected closeChannels(): void {
    this.scp?.close();
    this.scp = null;
  }

  async initialPath(): Promise<string> {
    const scp = this.scp;
    if (!scp) throw new Error("No SCP connection");
    const want = this.profile.remotePath?.trim();
    if (!want) return scp.home;
    const relative = want.replace(/^~(\/|$)/, "");
    const path = want.startsWith("/") ? want : `${scp.home.replace(/\/$/, "")}/${relative}`;
    try {
      const { stdout } = await scp.run(realpathScript(path), "Could not open the folder");
      return stdout.toString("utf8").replace(/\n$/, "");
    } catch {
      return scp.home;
    }
  }

  current(): ScpConnection {
    if (!this.scp || this.scp.closed) throw notConnected();
    return this.scp;
  }
}
