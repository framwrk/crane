import type {
  ConnectProfile,
  ConnectResult,
  ConnectionProtocol,
  SessionStatus,
  SessionStatusEvent,
} from "@shared/sftp/sftp.types";
import {
  type ConnectionAdapter,
  type ConnectionAdapterFactory,
  type ConnectionContext,
  type VerifyHostKey,
  notConnected,
  poolSizeFor,
  protocolOf,
} from "./connection-adapter";
import {
  ConnectionCancelledError,
  SSH_AUTH_EXHAUSTED_CODE,
  SSH_AUTH_EXHAUSTED_MESSAGE,
  isConnectionCancelledError,
} from "@shared/sftp/sftp-errors";
import type { S3Like, S3Target } from "../s3/s3-ops";
import type { SFTPWrapper, Client as SshClient } from "ssh2";
import { ftpTlsMode, isSsh } from "@shared/sftp/sftp.utils";
import type { Client as FtpClient } from "basic-ftp";
import { FtpConnectionAdapter } from "../ftp/ftp-connection";
import { S3ConnectionAdapter } from "../s3/s3-connection";
import type { ScpConnection } from "../scp/scp-client";
import { ScpConnectionAdapter } from "../scp/scp-connection";
import { Session } from "./session";
import { SftpConnectionAdapter } from "./sftp-connection";
import type { SmbConnection } from "../smb/smb-client";
import { SmbConnectionAdapter } from "../smb/smb-connection";
import type { WebDavConnection } from "../webdav/webdav-client";
import { WebDavConnectionAdapter } from "../webdav/webdav-connection";
import { openSshClient } from "../ssh/ssh-connection";
import { publicS3Error } from "../s3/s3-client";

export interface SessionManagerHooks {
  verifyHostKey: VerifyHostKey;
  onStatus(event: SessionStatusEvent): void;
}

export interface SessionManagerOptions {
  /** Reconnect dropped sessions with backoff instead of disconnecting. */
  autoReconnect?: boolean;
}

const ADAPTERS: Record<ConnectionProtocol, new (profile: ConnectProfile, context: ConnectionContext) => ConnectionAdapter> = {
  sftp: SftpConnectionAdapter,
  scp: ScpConnectionAdapter,
  ftp: FtpConnectionAdapter,
  ftps: FtpConnectionAdapter,
  "ftps-implicit": FtpConnectionAdapter,
  s3: S3ConnectionAdapter,
  smb: SmbConnectionAdapter,
  webdav: WebDavConnectionAdapter,
  webdavs: WebDavConnectionAdapter,
};

const REDACTED = "[redacted]";

/** Keep submitted credentials out of errors that cross IPC. */
export function redactConnectError(err: unknown, profile: ConnectProfile): unknown {
  if (!(err instanceof Error) || !err.message) return err;
  if (isConnectionCancelledError(err)) return err;
  const sshAuthFailure =
    isSsh(protocolOf(profile)) &&
    ((err as NodeJS.ErrnoException).code === SSH_AUTH_EXHAUSTED_CODE || err.message === SSH_AUTH_EXHAUSTED_MESSAGE);
  if (sshAuthFailure) return err;
  const secrets =
    profile.auth.method === "password"
      ? [profile.auth.password]
      : profile.auth.method === "key"
        ? [profile.auth.passphrase]
        : profile.auth.method === "s3"
          ? [profile.auth.secretAccessKey, profile.auth.sessionToken]
          : [];
  for (const secret of secrets) {
    if (secret) err.message = err.message.split(secret).join(REDACTED);
  }
  return err;
}

/**
 * Every open Session, by ID. `Session` runs each one's lifecycle and its
 * adapter holds the live connection; callers reach both through here.
 */
export class SessionManager {
  private sessions = new Map<string, Session>();
  private seq = 0;
  private attempts = new Map<string, () => void>();

  constructor(
    private hooks: SessionManagerHooks,
    private getOptions: () => SessionManagerOptions = () => ({}),
    private createAdapter: ConnectionAdapterFactory = (profile, context) => new ADAPTERS[protocolOf(profile)](profile, context),
  ) {}

  /**
   * Dial a second, independent SSH connection for an interactive terminal.
   * The returned client is not tracked here; TerminalSessions owns its
   * lifetime. Credentials stay in the main process either way.
   */
  async openTerminalClient(sessionId: string): Promise<SshClient> {
    const session = this.mustGet(sessionId);
    if (!isSsh(protocolOf(session.profile))) {
      const err: NodeJS.ErrnoException = new Error("Terminal is available for SFTP and SCP connections only");
      err.code = "ENOTSSH";
      throw err;
    }
    if (session.status !== "connected") throw notConnected();
    return openSshClient(session.profile, (input) => this.hooks.verifyHostKey(input));
  }

  /** Open a Session and find the folder it starts in. */
  async connect(profile: ConnectProfile, attemptId?: string): Promise<ConnectResult> {
    try {
      return await this.openConnection(profile, attemptId);
    } catch (err) {
      if (protocolOf(profile) === "s3") throw publicS3Error(err);
      throw redactConnectError(err, profile);
    }
  }

  private async openConnection(profile: ConnectProfile, attemptId?: string): Promise<ConnectResult> {
    const id = `s${++this.seq}`;
    const session = new Session(id, profile, {
      createAdapter: (onDrop) =>
        this.createAdapter(profile, { verifyHostKey: (input) => this.hooks.verifyHostKey(input), onDrop }),
      autoReconnect: () => this.getOptions().autoReconnect !== false,
      onStatus: (status, detail) => this.hooks.onStatus({ sessionId: id, status, detail }),
      onEnd: () => this.sessions.delete(id),
    });
    this.sessions.set(id, session);
    const opening = session.start().then((initialPath) => ({ sessionId: id, initialPath }));
    if (!attemptId) return opening;

    const cancelled = new Promise<never>((_, reject) => {
      this.attempts.set(attemptId, () => {
        session.cancel();
        reject(new ConnectionCancelledError());
      });
    });
    try {
      return await Promise.race([opening, cancelled]);
    } finally {
      this.attempts.delete(attemptId);
    }
  }

  /** Abandon a connect that is still opening; a no-op once it has settled. */
  cancelConnect(attemptId: string): void {
    this.attempts.get(attemptId)?.();
  }

  /** Report a failed operation. The Session's adapter decides whether the connection dropped. */
  noteFailure(sessionId: string, err: unknown): void {
    this.sessions.get(sessionId)?.noteFailure(err);
  }

  /** User-triggered retry after reconnects were exhausted. */
  reconnectNow(sessionId: string): void {
    this.mustGet(sessionId).reconnectNow();
  }

  disconnect(sessionId: string): void {
    this.sessions.get(sessionId)?.disconnect();
  }

  disconnectAll(): void {
    // Cancel connect attempts first: their cancellation callbacks reject the
    // pending renderer promise and dispose any session that is still opening.
    for (const cancel of [...this.attempts.values()]) cancel();
    for (const id of [...this.sessions.keys()]) this.disconnect(id);
  }

  /** Live sessions, including ones still connecting or reconnecting. */
  sessionCount(): number {
    return this.sessions.size;
  }

  private mustGet(sessionId: string): Session {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("Unknown session");
    return session;
  }

  /** The Session's adapter while it is connected over the given protocol. */
  private connected<A extends ConnectionAdapter>(sessionId: string, kind: new (...args: never[]) => A): A {
    const { adapter, status } = this.mustGet(sessionId);
    if (status !== "connected" || !(adapter instanceof kind)) throw notConnected();
    return adapter;
  }

  status(sessionId: string): SessionStatus {
    return this.mustGet(sessionId).status;
  }

  /**
   * Main-only copy of a live session's connect profile, secret included.
   * Never return this from an IPC handler; the renderer gets only a Favorite.
   */
  profileOf(sessionId: string): ConnectProfile {
    return structuredClone(this.mustGet(sessionId).profile);
  }

  protocol(sessionId: string): ConnectionProtocol {
    return protocolOf(this.mustGet(sessionId).profile);
  }

  host(sessionId: string): string {
    return this.mustGet(sessionId).profile.host;
  }

  transferConcurrency(sessionId: string): number {
    return poolSizeFor(this.mustGet(sessionId).profile) - 1;
  }

  /**
   * Drop a stuck or broken browse SFTP channel so the next browse call opens
   * a fresh one on the existing SSH transport.
   */
  invalidateBrowseChannel(sessionId: string, expected?: SFTPWrapper): void {
    const adapter = this.sessions.get(sessionId)?.adapter;
    if (adapter instanceof SftpConnectionAdapter) adapter.invalidateBrowseChannel(expected);
  }

  /** Return the dedicated browse channel, reopening it if previously invalidated. */
  async ensureBrowseChannel(sessionId: string): Promise<SFTPWrapper> {
    return this.connected(sessionId, SftpConnectionAdapter).browseChannel();
  }

  /** Dedicated FTP client. Callers must serialize operations on it. */
  browseFtpClient(sessionId: string): FtpClient {
    return this.connected(sessionId, FtpConnectionAdapter).browseClient();
  }

  /** Checked S3 request surface; the SDK client is shareable and stateless. */
  s3Session(sessionId: string): { client: S3Like; target: S3Target } {
    return this.connected(sessionId, S3ConnectionAdapter).current();
  }

  /** The session's SMB connection; shared by browsing and transfers. */
  smbConnection(sessionId: string): SmbConnection {
    return this.connected(sessionId, SmbConnectionAdapter).current();
  }

  /** The session's SCP exec-channel gate; shared by browsing and transfers. */
  scpConnection(sessionId: string): ScpConnection {
    return this.connected(sessionId, ScpConnectionAdapter).current();
  }

  /** The session's WebDAV connection; shared by browsing and transfers. */
  webdavConnection(sessionId: string): WebDavConnection {
    return this.connected(sessionId, WebDavConnectionAdapter).current();
  }

  /**
   * Lease a multiplexed SFTP channel for concurrent metadata ops and small-file
   * transfers. Multiple callers share the same SFTPWrapper (ssh2 multiplexes by
   * reqid) within the session's channel budget. Passing broken=true evicts and
   * closes the channel so stalled/dead channels are never reused.
   */
  async acquireSharedTransferChannel(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ sftp: SFTPWrapper; release: (broken?: boolean) => void }> {
    signal?.throwIfAborted();
    const { resource, release } = await this.connected(sessionId, SftpConnectionAdapter).channels.acquireShared(signal);
    return { sftp: resource, release };
  }

  /**
   * Lease a transfer channel from the pool (§3.3). Callers MUST release();
   * pass broken=true if the channel errored so it gets discarded.
   */
  async acquireTransferChannel(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ sftp: SFTPWrapper; release: (broken?: boolean) => void }> {
    signal?.throwIfAborted();
    const { resource, release } = await this.connected(sessionId, SftpConnectionAdapter).channels.acquire(signal);
    return { sftp: resource, release };
  }

  /** Lease an independent FTP control connection for one transfer/endpoint. */
  async acquireFtpClient(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ client: FtpClient; release: (broken?: boolean) => void }> {
    signal?.throwIfAborted();
    const { profile } = this.mustGet(sessionId);
    if (protocolOf(profile) !== "ftp" && !ftpTlsMode(protocolOf(profile))) {
      throw new Error("Not an FTP session");
    }
    const { resource, release } = await this.connected(sessionId, FtpConnectionAdapter).clients.acquire(signal);
    return { client: resource, release };
  }
}
