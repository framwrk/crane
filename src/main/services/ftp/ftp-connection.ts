import {
  type ConnectionAdapter,
  type ConnectionContext,
  type ConnectionEnding,
  endingError,
  notConnected,
  poolSizeFor,
  protocolOf,
} from "../sftp/connection-adapter";
import type { ConnectProfile } from "@shared/sftp/sftp.types";
import { Client as FtpClient } from "basic-ftp";
import { LeasePool } from "../sftp/lease-pool";
import { ftpTlsMode } from "@shared/sftp/sftp.utils";

async function openFtpClient(profile: ConnectProfile, onClient?: (client: FtpClient) => void): Promise<FtpClient> {
  if (profile.auth.method !== "password") {
    throw new Error("FTP and FTPS require password authentication");
  }
  const tls = ftpTlsMode(protocolOf(profile));
  const client = new FtpClient(20_000);
  onClient?.(client);
  try {
    await client.access({
      host: profile.host,
      port: profile.port,
      user: profile.username,
      password: profile.auth.password,
      secure: tls === "explicit" ? true : tls === "implicit" ? "implicit" : false,
      ...(tls ? { secureOptions: { rejectUnauthorized: profile.tlsRejectUnauthorized !== false } } : {}),
    });
    return client;
  } catch (err) {
    client.close();
    throw err;
  }
}

/** FTP and FTPS: one client kept for browsing, and a pool of them for transfers. */
export class FtpConnectionAdapter implements ConnectionAdapter {
  private browse: FtpClient | null = null;
  /** Transfer clients, each its own signed-in control connection. */
  readonly clients: LeasePool<FtpClient>;

  constructor(
    private profile: ConnectProfile,
    private context: ConnectionContext,
  ) {
    this.clients = new LeasePool<FtpClient>({
      size: poolSizeFor(profile),
      open: () => openFtpClient(profile),
      close: (client) => client.close(),
      isClosed: (client) => client.closed,
    });
  }

  async open(): Promise<void> {
    // Keep the client before the greeting so close() can end a handshake that
    // is still waiting for one.
    const client = await openFtpClient(this.profile, (created) => (this.browse = created));
    // Held again in case close() let go of it and it still connected.
    this.browse = client;
    const socket = client.ftp.socket;
    socket.once("close", () => this.context.onDrop());
    // The library handles its own connection errors; this listener prevents
    // a late socket error from becoming uncaught while close drives recovery.
    socket.on("error", () => {});
  }

  close(ending: ConnectionEnding): void {
    this.browse?.close();
    this.browse = null;
    this.clients.close(endingError(ending));
  }

  async initialPath(): Promise<string> {
    const ftp = this.browse;
    if (!ftp) throw new Error("No FTP client");
    const want = this.profile.remotePath?.trim();
    if (want) {
      try {
        await ftp.cd(want);
        return await ftp.pwd();
      } catch {
        // Fall through to the login directory.
      }
    }
    return ftp.pwd();
  }

  browseClient(): FtpClient {
    if (!this.browse || this.browse.closed) throw notConnected();
    return this.browse;
  }
}
