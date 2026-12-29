import { notConnected, poolSizeFor } from "./connection-adapter";
import { LeasePool } from "./lease-pool";
import type { SFTPWrapper } from "ssh2";
import { SshConnectionAdapter } from "../ssh/ssh-connection";
import { boundedAcquire } from "../../utils/concurrency";

/** ssh2's subsystem refusal hides the useful next step. */
function sftpError(err: Error): Error {
  if (!/Unable to start subsystem: sftp/i.test(err.message)) return err;
  return Object.assign(new Error("This server doesn't offer SFTP. Connect with SCP instead."), { code: "ENOSFTP" });
}

function endChannel(channel: SFTPWrapper): void {
  try {
    channel.end();
  } catch {
    // already closed
  }
}

/** SFTP: one channel kept for browsing, and a pool of them for transfers. */
export class SftpConnectionAdapter extends SshConnectionAdapter {
  private browse: SFTPWrapper | null = null;
  private browseOpening: Promise<SFTPWrapper> | null = null;
  /** Transfer channels. */
  readonly channels = new LeasePool<SFTPWrapper>({
    size: poolSizeFor(this.profile),
    open: () => this.openChannel(),
    close: (channel) => channel.end(),
    onClosed: (channel, closed) => {
      channel.on("error", () => {});
      channel.once("close", closed);
    },
  });

  private openChannel(): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      this.client.sftp((err, channel) => (err ? reject(err) : resolve(channel)));
    });
  }

  protected async openChannels(): Promise<void> {
    this.browse = await this.openChannel().catch((err: Error) => {
      throw sftpError(err);
    });
  }

  protected closeChannels(reason: Error): void {
    this.browse = null;
    this.browseOpening = null;
    this.channels.close(reason);
  }

  async initialPath(): Promise<string> {
    const sftp = this.browse;
    if (!sftp) throw new Error("No SFTP channel");
    const realpath = (p: string): Promise<string> =>
      new Promise((resolve, reject) => sftp.realpath(p, (err, resolved) => (err ? reject(err) : resolve(resolved))));
    const want = this.profile.remotePath?.trim();
    if (want) {
      try {
        return await realpath(want);
      } catch {
        // Fall through to home if the requested path is bad.
      }
    }
    return realpath(".");
  }

  /** The browse channel, reopened if it was invalidated. */
  async browseChannel(): Promise<SFTPWrapper> {
    if (this.browse) return this.browse;
    if (this.browseOpening) return this.browseOpening;
    const opening = boundedAcquire(this.openChannel(), endChannel).then((sftp) => {
      if (this.closed) {
        endChannel(sftp);
        throw notConnected();
      }
      sftp.on("error", () => {});
      this.browse = sftp;
      return sftp;
    });
    this.browseOpening = opening;
    try {
      return await opening;
    } finally {
      if (this.browseOpening === opening) this.browseOpening = null;
    }
  }

  /** Drop a stuck browse channel, unless it is no longer the expected one. */
  invalidateBrowseChannel(expected?: SFTPWrapper): void {
    const stale = this.browse;
    if (!stale || (expected && stale !== expected)) return;
    this.browse = null;
    endChannel(stale);
  }
}
