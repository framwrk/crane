import { type BaseAgent, type ConnectConfig, type SFTPWrapper, Client as SshClient, createAgent } from "ssh2";
import type {
  ConnectProfile,
  ConnectResult,
  ConnectionProtocol,
  SessionStatus,
  SessionStatusEvent,
} from "@shared/sftp/sftp.types";
import {
  ConnectionCancelledError,
  SSH_AUTH_EXHAUSTED_CODE,
  SSH_AUTH_EXHAUSTED_MESSAGE,
  isConnectionCancelledError,
} from "@shared/sftp/sftp-errors";
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from "@shared/prefs/prefs.constants";
import { ListObjectsV2Command, type S3Client } from "@aws-sdk/client-s3";
import { type S3Like, type S3Target } from "../s3/s3-ops";
import {
  type SmbConnection,
  isConnectivityError as isSmbConnectivityError,
  normalizePath as normalizeSmbPath,
  openSmbConnection,
} from "../smb/smb-client";
import {
  type WebDavConnection,
  isConnectivityError as isWebDavConnectivityError,
  normalizePath as normalizeWebDavPath,
  openWebDavConnection,
} from "../webdav/webdav-client";
import {
  createS3Client,
  credentialsFromProfile,
  isConnectivityError,
  normalizeS3Error,
  publicS3Error,
  s3ConfigFromProfile,
} from "../s3/s3-client";
import { ftpTlsMode, isSsh, isWebDav } from "@shared/sftp/sftp.utils";
import { locationFor, prefixForPath } from "../s3/s3-path";
import { Client as FtpClient } from "basic-ftp";
import { ScpConnection } from "../scp/scp-client";
import { createHash } from "crypto";
import { expandHome } from "@shared/path/path.utils";
import { promises as fs } from "fs";
import { homedir } from "os";
import { realpathScript } from "../scp/scp-shell";

export interface HostKeyDecisionInput {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
}

export interface SessionManagerHooks {
  /** Resolve true to trust the presented host key. */
  verifyHostKey(input: HostKeyDecisionInput): Promise<boolean>;
  onStatus(event: SessionStatusEvent): void;
}

export interface SessionManagerOptions {
  /** Reconnect dropped sessions with backoff instead of disconnecting. */
  autoReconnect?: boolean;
}

interface ChannelPool {
  free: SFTPWrapper[];
  total: number;
  waiters: { resolve: (sftp: SFTPWrapper) => void; reject: (err: Error) => void }[];
}

interface SharedChannelEntry {
  sftp: SFTPWrapper;
  active: number;
  evicted: boolean;
}

interface SharedChannelPool {
  channels: SharedChannelEntry[];
  opening: Promise<SharedChannelEntry> | null;
}

interface FtpPool {
  free: FtpClient[];
  total: number;
  waiters: { resolve: (client: FtpClient) => void; reject: (err: Error) => void }[];
}

interface Session {
  id: string;
  profile: ConnectProfile;
  generation: number;
  client: SshClient | null;
  ftp: FtpClient | null;
  s3: S3Client | null;
  s3Target: S3Target | null;
  smb: SmbConnection | null;
  webdav: WebDavConnection | null;
  scp: ScpConnection | null;
  sftp: SFTPWrapper | null;
  browseOpening?: Promise<SFTPWrapper> | null;
  pool: ChannelPool;
  sharedPool?: SharedChannelPool;
  ftpPool: FtpPool;
  status: SessionStatus;
  closing: boolean;
  reconnectAttempt: number;
  reconnectTimer: NodeJS.Timeout | null;
  dropNotified: boolean;
}

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

function boundedAcquire<T>(pending: Promise<T>, discard: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      reject(Object.assign(new Error("Transfer connection timed out"), { code: "ETIMEDOUT" }));
    }, 20_000);
    pending.then(
      (value) => {
        clearTimeout(timer);
        if (expired) discard(value);
        else resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function onceRelease(fn: (broken: boolean) => void): (broken?: boolean) => void {
  let released = false;
  return (broken = false) => {
    if (!released) {
      released = true;
      fn(broken);
    }
  };
}

export function parseKeyType(keyBlob: Buffer): string {
  try {
    const len = keyBlob.readUInt32BE(0);
    return keyBlob.subarray(4, 4 + len).toString("ascii");
  } catch {
    return "unknown";
  }
}

export function protocolOf(profile: ConnectProfile): ConnectionProtocol {
  if (
    profile.protocol === "scp" ||
    profile.protocol === "ftp" ||
    profile.protocol === "ftps" ||
    profile.protocol === "ftps-implicit" ||
    profile.protocol === "s3" ||
    profile.protocol === "smb" ||
    profile.protocol === "webdav" ||
    profile.protocol === "webdavs"
  ) {
    return profile.protocol;
  }
  return "sftp";
}

function poolSizeFor(profile: ConnectProfile): number {
  const requested = profile.concurrency ?? DEFAULT_CONCURRENCY;
  const streams = Number.isFinite(requested)
    ? Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(requested)))
    : DEFAULT_CONCURRENCY;
  return streams + 1;
}

export function fingerprintOf(keyBlob: Buffer): string {
  return "SHA256:" + createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
}

/**
 * ssh2 reports exhausted credentials as "All configured authentication
 * methods failed", which reads like an internal fault rather than a failed
 * connection attempt. Replace it with a stable app-owned code and wording.
 */
export function connectionError(err: Error): Error {
  if (!/All configured authentication methods failed/i.test(err.message)) return err;
  return Object.assign(new Error(SSH_AUTH_EXHAUSTED_MESSAGE), { code: SSH_AUTH_EXHAUSTED_CODE });
}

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

/** ssh2's subsystem refusal hides the useful next step. */
function sftpError(err: Error): Error {
  if (!/Unable to start subsystem: sftp/i.test(err.message)) return err;
  return Object.assign(new Error("This server doesn't offer SFTP. Connect with SCP instead."), { code: "ENOSFTP" });
}

async function resolveSshAgent(): Promise<BaseAgent> {
  const socketPath = process.env.SSH_AUTH_SOCK;
  if (!socketPath?.trim()) {
    const err: NodeJS.ErrnoException = new Error("SSH agent authentication is unavailable: SSH_AUTH_SOCK is not set");
    err.code = "ENOAGENT";
    throw err;
  }
  const agent = createAgent(socketPath);
  const keys = await new Promise<unknown[]>((resolve, reject) => {
    agent.getIdentities((error, identities) => {
      if (error) {
        const err: NodeJS.ErrnoException = new Error(`Unable to connect to the SSH agent at ${socketPath}: ${error.message}`);
        err.code = "ENOAGENT";
        reject(err);
        return;
      }
      resolve(identities ?? []);
    });
  });
  if (keys.length === 0) {
    const err: NodeJS.ErrnoException = new Error(
      `The SSH agent at ${socketPath} has no usable keys. Add a key to the agent and try again.`,
    );
    err.code = "ENOAGENT";
    throw err;
  }
  return agent;
}

export class SessionManager {
  private sessions = new Map<string, Session>();
  private seq = 0;
  private attempts = new Map<string, () => void>();
  private readonly closedChannels = new WeakSet<SFTPWrapper>();

  constructor(
    private hooks: SessionManagerHooks,
    private getOptions: () => SessionManagerOptions = () => ({}),
  ) {}

  private setStatus(session: Session, status: SessionStatus, detail?: string): void {
    // A late handshake can finish after its session left the map. Do not emit
    // a connected status for work the user already disconnected.
    if (status === "connected" && (session.closing || !this.sessions.has(session.id))) return;
    session.status = status;
    this.hooks.onStatus({ sessionId: session.id, status, detail });
  }

  private async buildConnectConfig(profile: ConnectProfile): Promise<Parameters<SshClient["connect"]>[0]> {
    const base: ConnectConfig = {
      host: profile.host,
      port: profile.port,
      username: profile.username,
      keepaliveInterval: profile.keepaliveIntervalMs ?? 15000,
      keepaliveCountMax: 3,
      readyTimeout: 20000,
      // ssh2 offers compression only when asked; 'none' stays in the list so a
      // server that refuses zlib can still complete the handshake.
      ...(profile.compression ? { algorithms: { compress: ["zlib@openssh.com", "zlib", "none"] } } : {}),
      hostVerifier: (key: Buffer, verify: (valid: boolean) => void): void => {
        this.hooks
          .verifyHostKey({
            host: profile.host,
            port: profile.port,
            keyType: parseKeyType(key),
            fingerprint: fingerprintOf(key),
          })
          .then(verify, () => verify(false));
      },
    };
    if (profile.auth.method === "password") {
      return { ...base, password: profile.auth.password };
    }
    if (profile.auth.method === "agent") {
      return { ...base, agent: await resolveSshAgent() };
    }
    if (profile.auth.method !== "key") {
      throw new Error("S3 sessions do not use SSH authentication");
    }
    const privateKey = await fs.readFile(expandHome(profile.auth.keyPath.trim(), homedir()));
    return {
      ...base,
      privateKey,
      ...(profile.auth.passphrase ? { passphrase: profile.auth.passphrase } : {}),
    };
  }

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
    if (session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    const config = await this.buildConnectConfig(session.profile);
    const client = new SshClient();
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        cleanup();
        reject(connectionError(err));
      };
      const onReady = (): void => {
        cleanup();
        resolve();
      };
      const cleanup = (): void => {
        client.removeListener("ready", onReady);
        client.removeListener("error", onError);
      };
      client.once("ready", onReady);
      client.once("error", onError);
      client.connect(config);
    });
    // Post-handshake errors must not become uncaught exceptions.
    client.on("error", () => {});
    return client;
  }

  /** Open the connection and the dedicated browse channel. */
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
    const session: Session = {
      id,
      profile,
      generation: 0,
      client: isSsh(protocolOf(profile)) ? new SshClient() : null,
      ftp: null,
      s3: null,
      s3Target: null,
      smb: null,
      webdav: null,
      scp: null,
      sftp: null,
      pool: { free: [], total: 0, waiters: [] },
      sharedPool: { channels: [], opening: null },
      ftpPool: { free: [], total: 0, waiters: [] },
      status: "connecting",
      closing: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      dropNotified: false,
    };
    this.sessions.set(id, session);
    this.setStatus(session, "connecting");

    const open = async (): Promise<ConnectResult> => {
      try {
        await this.dial(session);
        // A disconnect during a late handshake must dispose the result instead
        // of leaving an untracked live client behind.
        if (session.closing || !this.sessions.has(id)) {
          this.disposeSession(session);
          throw new ConnectionCancelledError();
        }
        session.client?.on("close", () => this.handleDrop(session));
        this.watchFtpDrop(session);
        const initialPath = await this.resolveInitialPath(session);
        if (session.closing || !this.sessions.has(id)) {
          this.disposeSession(session);
          throw new ConnectionCancelledError();
        }
        return { sessionId: id, initialPath };
      } catch (err) {
        this.disposeSession(session);
        this.sessions.delete(id);
        throw err;
      }
    };
    if (!attemptId) return open();

    let cancelled = false;
    const aborted = new Promise<never>((_, reject) => {
      this.attempts.set(attemptId, () => {
        cancelled = true;
        this.abandon(session);
        reject(new ConnectionCancelledError());
      });
    });
    const opening = open();
    opening.then(
      () => cancelled && this.abandon(session),
      () => {},
    );
    try {
      return await Promise.race([opening, aborted]);
    } finally {
      this.attempts.delete(attemptId);
    }
  }

  /** Abandon a connect that is still opening; a no-op once it has settled. */
  cancelConnect(attemptId: string): void {
    this.attempts.get(attemptId)?.();
  }

  private abandon(session: Session): void {
    this.disposeSession(session);
    if (this.sessions.delete(session.id)) this.setStatus(session, "disconnected", "Connection cancelled");
  }

  /** Release a session's clients and pools without emitting a status event. */
  private disposeSession(session: Session): void {
    session.closing = true;
    session.sftp = null;
    session.browseOpening = null;
    session.client?.destroy();
    session.ftp?.close();
    session.s3?.destroy();
    session.s3 = null;
    this.closeSmb(session);
    this.closeWebDav(session);
    this.closeScp(session);
    session.generation++;
    this.resetPool(session, new Error("Connection cancelled"));
    this.resetFtpPool(session, new Error("Connection cancelled"));
  }

  private async dial(session: Session): Promise<void> {
    if (session.closing || !this.sessions.has(session.id)) throw new ConnectionCancelledError();
    const protocol = protocolOf(session.profile);
    if (protocol === "s3") {
      await this.dialS3(session);
      return;
    }
    if (protocol === "smb") {
      await this.dialSmb(session);
      return;
    }
    if (isWebDav(protocol)) {
      await this.dialWebDav(session);
      return;
    }
    if (!isSsh(protocol)) {
      await this.dialFtp(session);
      return;
    }
    const expectedGeneration = session.generation;
    const config = await this.buildConnectConfig(session.profile);
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      throw new ConnectionCancelledError();
    }
    const client = session.client;
    if (!client) throw new Error("No SSH client");
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          cleanup();
          reject(connectionError(err));
        };
        const onReady = (): void => {
          cleanup();
          resolve();
        };
        const cleanup = (): void => {
          client.removeListener("ready", onReady);
          client.removeListener("error", onError);
        };
        client.once("ready", onReady);
        client.once("error", onError);
        client.connect(config);
      });
    } catch (err) {
      client.destroy();
      throw err;
    }
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      client.destroy();
      return;
    }
    try {
      if (protocol === "scp") {
        const scp = await ScpConnection.open(client, poolSizeFor(session.profile));
        if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
          scp.close();
          client.destroy();
          return;
        }
        this.closeScp(session);
        session.scp = scp;
      } else {
        const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
          client.sftp((err, ch) => (err ? reject(sftpError(err)) : resolve(ch)));
        });
        if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
          try {
            sftp.end();
          } catch {
            // already closed
          }
          client.destroy();
          return;
        }
        session.sftp = sftp;
      }
    } catch (err) {
      client.end();
      throw err;
    }
    // Post-handshake errors must not become uncaught exceptions.
    client.on("error", () => {});
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      client.destroy();
      return;
    }
    session.reconnectAttempt = 0;
    session.dropNotified = false;
    this.resetPool(session, new Error("Connection replaced"));
    session.generation++;
    this.setStatus(session, "connected");
  }

  private async openFtpClient(profile: ConnectProfile, onClient?: (client: FtpClient) => void): Promise<FtpClient> {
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

  private async dialFtp(session: Session): Promise<void> {
    const expectedGeneration = session.generation;
    // Publish the client before the greeting so a bulk disconnect can close a
    // handshake that has no tracked client yet.
    let pending: FtpClient | null = null;
    const client = await this.openFtpClient(session.profile, (created) => {
      pending = created;
      session.ftp = created;
    }).catch((err) => {
      if (session.ftp === pending) session.ftp = null;
      throw err;
    });
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      client.close();
      if (session.ftp === client) session.ftp = null;
      return;
    }
    session.ftp = client;
    session.reconnectAttempt = 0;
    session.dropNotified = false;
    this.resetFtpPool(session, new Error("Connection replaced"));
    session.generation++;
    this.setStatus(session, "connected");
  }

  private async dialS3(session: Session): Promise<void> {
    const expectedGeneration = session.generation;
    const config = s3ConfigFromProfile(session.profile);
    const credentials = credentialsFromProfile(session.profile);
    const client = createS3Client(config, credentials);
    const target: S3Target = {
      bucket: config.bucket,
      location: locationFor(session.profile.remotePath),
      ...(config.preset ? { preset: config.preset } : {}),
    };
    try {
      await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefixForPath(target.location, "/"),
          MaxKeys: 1,
        }),
      );
    } catch (err) {
      client.destroy();
      throw normalizeS3Error(err);
    }
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      client.destroy();
      return;
    }
    session.s3?.destroy();
    session.s3 = client;
    session.s3Target = target;
    session.reconnectAttempt = 0;
    session.dropNotified = false;
    this.resetPool(session, new Error("Connection replaced"));
    this.resetFtpPool(session, new Error("Connection replaced"));
    session.generation++;
    this.setStatus(session, "connected");
  }

  private async dialSmb(session: Session): Promise<void> {
    const expectedGeneration = session.generation;
    const connection = await openSmbConnection(session.profile);
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      connection.close();
      return;
    }
    this.closeSmb(session);
    session.smb = connection;
    connection.onClose(() => {
      if (session.smb !== connection) return;
      session.smb = null;
      this.handleDrop(session);
    });
    session.reconnectAttempt = 0;
    session.dropNotified = false;
    session.generation++;
    this.setStatus(session, "connected");
  }

  private closeSmb(session: Session): void {
    const connection = session.smb;
    session.smb = null;
    connection?.close();
  }

  private async dialWebDav(session: Session): Promise<void> {
    const expectedGeneration = session.generation;
    const connection = await openWebDavConnection(session.profile);
    if (session.closing || !this.sessions.has(session.id) || session.generation !== expectedGeneration) {
      connection.close();
      return;
    }
    this.closeWebDav(session);
    session.webdav = connection;
    session.reconnectAttempt = 0;
    session.dropNotified = false;
    session.generation++;
    this.setStatus(session, "connected");
  }

  private closeScp(session: Session): void {
    const connection = session.scp;
    session.scp = null;
    connection?.close();
  }

  private closeWebDav(session: Session): void {
    const connection = session.webdav;
    session.webdav = null;
    connection?.close();
  }

  private watchFtpDrop(session: Session): void {
    const ftp = session.ftp;
    if (!ftp) return;
    const socket = ftp.ftp.socket;
    socket.once("close", () => {
      if (session.ftp === ftp) {
        session.ftp = null;
        this.handleDrop(session);
      }
    });
    // The library handles its own connection errors; this listener prevents
    // a late socket error from becoming uncaught while close drives recovery.
    socket.on("error", () => {});
  }

  private async resolveInitialPath(session: Session): Promise<string> {
    const want = session.profile.remotePath?.trim();
    if (protocolOf(session.profile) === "s3") {
      return "/";
    }
    if (protocolOf(session.profile) === "smb") {
      const smb = session.smb;
      if (!smb) throw new Error("No SMB connection");
      if (!want) return "/";
      const path = normalizeSmbPath(want);
      const stats = await smb.run((client) => client.stat(smb.path(path))).catch(() => null);
      return stats?.isDirectory ? path : "/";
    }
    if (isWebDav(protocolOf(session.profile))) {
      const webdav = session.webdav;
      if (!webdav) throw new Error("No WebDAV connection");
      if (!want) return "/";
      const path = normalizeWebDavPath(want);
      const [resource] = await webdav.propfind(path, 0, true).catch(() => []);
      return resource?.isDir ? path : "/";
    }
    if (protocolOf(session.profile) === "scp") {
      const scp = session.scp;
      if (!scp) throw new Error("No SCP connection");
      if (!want) return scp.home;
      const relative = want.replace(/^~(\/|$)/, "");
      const path = want.startsWith("/") ? want : `${scp.home.replace(/\/$/, "")}/${relative}`;
      return (await this.scpRealpath(scp, path)) ?? scp.home;
    }
    if (protocolOf(session.profile) !== "sftp") {
      const ftp = session.ftp;
      if (!ftp) throw new Error("No FTP client");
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
    const sftp = session.sftp;
    if (!sftp) throw new Error("No SFTP channel");
    const realpath = (p: string): Promise<string> =>
      new Promise((resolve, reject) => sftp.realpath(p, (err, resolved) => (err ? reject(err) : resolve(resolved))));
    if (want) {
      try {
        return await realpath(want);
      } catch {
        // Fall through to home if the requested path is bad.
      }
    }
    return realpath(".");
  }

  private handleDrop(session: Session): void {
    if (session.closing || !this.sessions.has(session.id)) return;
    if (session.dropNotified) return;
    session.dropNotified = true;
    session.sftp = null;
    session.browseOpening = null;
    session.s3?.destroy();
    session.s3 = null;
    this.closeSmb(session);
    this.closeWebDav(session);
    this.closeScp(session);
    session.generation++;
    this.resetPool(session, new Error("Connection lost"));
    this.resetFtpPool(session, new Error("Connection lost"));
    this.scheduleReconnect(session);
  }

  /** Called by S3 operations: only connectivity failures schedule a reconnect. */
  noteS3Failure(sessionId: string, err: unknown): void {
    const session = this.sessions.get(sessionId);
    if (!session || protocolOf(session.profile) !== "s3") return;
    if (session.status !== "connected" || !isConnectivityError(err)) return;
    this.handleDrop(session);
  }

  /** Called by SMB operations: only connectivity failures schedule a reconnect. */
  noteSmbFailure(sessionId: string, err: unknown): void {
    const session = this.sessions.get(sessionId);
    if (!session || protocolOf(session.profile) !== "smb") return;
    if (session.status !== "connected" || !isSmbConnectivityError(err)) return;
    this.handleDrop(session);
  }

  /** Called by WebDAV operations: only connectivity failures schedule a reconnect. */
  noteWebDavFailure(sessionId: string, err: unknown): void {
    const session = this.sessions.get(sessionId);
    if (!session || !isWebDav(protocolOf(session.profile))) return;
    if (session.status !== "connected" || !isWebDavConnectivityError(err)) return;
    this.handleDrop(session);
  }

  private sharedPoolOf(session: Session): SharedChannelPool {
    if (!session.sharedPool) session.sharedPool = { channels: [], opening: null };
    return session.sharedPool;
  }

  private evictSharedChannel(session: Session, entry: SharedChannelEntry, leaseGeneration: number): void {
    if (entry.evicted) return;
    entry.evicted = true;
    this.closedChannels.add(entry.sftp);
    const shared = session.sharedPool;
    if (shared) {
      const idx = shared.channels.indexOf(entry);
      if (idx !== -1) shared.channels.splice(idx, 1);
    }
    if (session.generation === leaseGeneration) {
      session.pool.total = Math.max(0, session.pool.total - 1);
    }
    try {
      entry.sftp.end();
    } catch {
      // already dead
    }
  }

  private resetPool(session: Session, err: Error): void {
    for (const channel of session.pool.free) channel.end();
    session.pool.free = [];
    if (session.sharedPool) {
      for (const entry of session.sharedPool.channels) {
        entry.evicted = true;
        this.closedChannels.add(entry.sftp);
        try {
          entry.sftp.end();
        } catch {
          // already dead
        }
      }
      session.sharedPool.channels = [];
      session.sharedPool.opening = null;
    }
    session.pool.total = 0;
    const waiters = session.pool.waiters.splice(0);
    for (const w of waiters) w.reject(err);
  }

  private resetFtpPool(session: Session, err: Error): void {
    for (const client of session.ftpPool.free) client.close();
    session.ftpPool.free = [];
    session.ftpPool.total = 0;
    const waiters = session.ftpPool.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(err);
  }

  private scheduleReconnect(session: Session): void {
    if (this.getOptions().autoReconnect === false) {
      this.setStatus(session, "disconnected", "Automatic reconnect is off");
      return;
    }
    const attempt = session.reconnectAttempt;
    if (attempt >= RECONNECT_DELAYS_MS.length) {
      this.setStatus(session, "disconnected", "Reconnect attempts exhausted");
      return;
    }
    session.reconnectAttempt = attempt + 1;
    this.setStatus(session, "reconnecting", `Attempt ${attempt + 1}`);
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      void this.tryReconnect(session);
    }, RECONNECT_DELAYS_MS[attempt]);
  }

  private async tryReconnect(session: Session): Promise<void> {
    if (session.closing || !this.sessions.has(session.id)) return;
    session.client?.removeAllListeners();
    session.client = isSsh(protocolOf(session.profile)) ? new SshClient() : null;
    session.ftp?.close();
    session.ftp = null;
    this.closeSmb(session);
    this.closeWebDav(session);
    this.closeScp(session);
    try {
      await this.dial(session);
      if (session.closing || !this.sessions.has(session.id)) {
        this.disposeSession(session);
        return;
      }
      session.client?.on("close", () => this.handleDrop(session));
      this.watchFtpDrop(session);
    } catch {
      if (session.closing || !this.sessions.has(session.id)) {
        this.disposeSession(session);
        return;
      }
      this.scheduleReconnect(session);
    }
  }

  /** User-triggered retry after reconnects were exhausted. */
  reconnectNow(sessionId: string): void {
    const session = this.mustGet(sessionId);
    if (session.status !== "disconnected") return;
    session.reconnectAttempt = 0;
    this.setStatus(session, "reconnecting", "Manual retry");
    void this.tryReconnect(session);
  }

  disconnect(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.closing = true;
    session.sftp = null;
    session.browseOpening = null;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    session.client?.end();
    session.ftp?.close();
    session.s3?.destroy();
    session.s3 = null;
    this.closeSmb(session);
    this.closeWebDav(session);
    this.closeScp(session);
    session.generation++;
    this.resetPool(session, new Error("Disconnected"));
    this.resetFtpPool(session, new Error("Disconnected"));
    this.sessions.delete(sessionId);
    this.setStatus(session, "disconnected", "Disconnected");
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

  /** The dedicated browse channel; throws while not connected. */
  browseChannel(sessionId: string): SFTPWrapper {
    const session = this.mustGet(sessionId);
    if (!session.sftp || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return session.sftp;
  }

  /**
   * Drop a stuck or broken browse SFTP channel so the next browse call opens
   * a fresh one on the existing SSH transport.
   */
  invalidateBrowseChannel(sessionId: string, expected?: SFTPWrapper): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.sftp) return;
    if (expected && session.sftp !== expected) return;
    const stale = session.sftp;
    session.sftp = null;
    try {
      stale.end();
    } catch {
      // already closed
    }
  }

  /** Return the dedicated browse channel, reopening it if previously invalidated. */
  async ensureBrowseChannel(sessionId: string): Promise<SFTPWrapper> {
    const session = this.mustGet(sessionId);
    if (session.status !== "connected" || session.closing) {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    if (session.sftp) return session.sftp;
    if (session.browseOpening) return session.browseOpening;
    const client = session.client;
    if (!client) {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    const generation = session.generation;
    const opening = boundedAcquire(
      new Promise<SFTPWrapper>((resolve, reject) => client.sftp((err, ch) => (err ? reject(err) : resolve(ch)))),
      (channel) => {
        try {
          channel.end();
        } catch {
          // already closed
        }
      },
    ).then((sftp) => {
      if (session.generation !== generation || session.status !== "connected" || session.closing) {
        try {
          sftp.end();
        } catch {
          // already closed
        }
        const err: NodeJS.ErrnoException = new Error("Not connected");
        err.code = "ENOTCONN";
        throw err;
      }
      sftp.on("error", () => {});
      session.sftp = sftp;
      return sftp;
    });
    session.browseOpening = opening;
    try {
      return await opening;
    } finally {
      if (session.browseOpening === opening) session.browseOpening = null;
    }
  }

  /** Dedicated FTP client. Callers must serialize operations on it. */
  browseFtpClient(sessionId: string): FtpClient {
    const session = this.mustGet(sessionId);
    if (!session.ftp || session.ftp.closed || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return session.ftp;
  }

  /** Checked S3 request surface; the SDK client is shareable and stateless. */
  s3Session(sessionId: string): { client: S3Like; target: S3Target } {
    const session = this.mustGet(sessionId);
    if (!session.s3 || !session.s3Target || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return { client: session.s3 as unknown as S3Like, target: session.s3Target };
  }

  /** The session's SMB connection; shared by browsing and transfers. */
  smbConnection(sessionId: string): SmbConnection {
    const session = this.mustGet(sessionId);
    if (!session.smb || session.smb.closed || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return session.smb;
  }

  /** The session's SCP exec-channel gate; shared by browsing and transfers. */
  scpConnection(sessionId: string): ScpConnection {
    const session = this.mustGet(sessionId);
    if (!session.scp || session.scp.closed || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return session.scp;
  }

  private async scpRealpath(scp: ScpConnection, path: string): Promise<string | null> {
    try {
      const { stdout } = await scp.run(realpathScript(path), "Could not open the folder");
      return stdout.toString("utf8").replace(/\n$/, "");
    } catch {
      return null;
    }
  }

  /** The session's WebDAV connection; shared by browsing and transfers. */
  webdavConnection(sessionId: string): WebDavConnection {
    const session = this.mustGet(sessionId);
    if (!session.webdav || session.webdav.closed || session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    return session.webdav;
  }

  private attachChannelClose(session: Session, sftp: SFTPWrapper, leaseGeneration: number): void {
    sftp.on("error", () => {});
    sftp.once("close", () => {
      this.closedChannels.add(sftp);
      const idx = session.pool.free.indexOf(sftp);
      if (idx !== -1) {
        session.pool.free.splice(idx, 1);
        if (session.generation === leaseGeneration) {
          session.pool.total = Math.max(0, session.pool.total - 1);
        }
        return;
      }
      const shared = session.sharedPool?.channels;
      if (shared) {
        const entry = shared.find((item) => item.sftp === sftp);
        if (entry) this.evictSharedChannel(session, entry, leaseGeneration);
      }
    });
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
    const session = this.mustGet(sessionId);
    if (session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    const leaseGeneration = session.generation;
    const shared = this.sharedPoolOf(session);
    const makeLease = (entry: SharedChannelEntry): { sftp: SFTPWrapper; release: (broken?: boolean) => void } => {
      entry.active++;
      return {
        sftp: entry.sftp,
        release: onceRelease((broken) => this.releaseSharedTransferChannel(session, entry, broken, leaseGeneration)),
      };
    };

    const pickHealthy = (): SharedChannelEntry | undefined => {
      let best: SharedChannelEntry | undefined;
      for (const entry of shared.channels) {
        if (entry.evicted || this.closedChannels.has(entry.sftp)) continue;
        if (!best || entry.active < best.active) best = entry;
      }
      return best;
    };

    const existing = pickHealthy();
    if (existing) return makeLease(existing);

    if (shared.opening) {
      let onAbort: (() => void) | undefined;
      const abortWait = signal
        ? new Promise<never>((_, reject) => {
            onAbort = (): void => {
              const err = new Error("Transfer aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          })
        : null;
      let entry: SharedChannelEntry;
      try {
        entry = abortWait ? await Promise.race([shared.opening, abortWait]) : await shared.opening;
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
      signal?.throwIfAborted();
      if (session.generation !== leaseGeneration || session.status !== "connected") {
        throw new Error("Connection replaced");
      }
      if (!entry.evicted && !this.closedChannels.has(entry.sftp)) return makeLease(entry);
      return this.acquireSharedTransferChannel(sessionId, signal);
    }

    while (session.pool.free.length > 0) {
      const pooled = session.pool.free.pop()!;
      if (!this.closedChannels.has(pooled)) {
        const entry: SharedChannelEntry = { sftp: pooled, active: 0, evicted: false };
        shared.channels.push(entry);
        return makeLease(entry);
      }
      session.pool.total = Math.max(0, session.pool.total - 1);
    }

    if (session.pool.total < poolSizeFor(session.profile)) {
      session.pool.total++;
      const opening = (async (): Promise<SharedChannelEntry> => {
        try {
          const sftp = await boundedAcquire(
            new Promise<SFTPWrapper>((resolve, reject) => session.client!.sftp((err, ch) => (err ? reject(err) : resolve(ch)))),
            (channel) => channel.end(),
          );
          if (session.generation !== leaseGeneration || session.status !== "connected") {
            sftp.end();
            throw new Error("Connection replaced");
          }
          this.attachChannelClose(session, sftp, leaseGeneration);
          const entry: SharedChannelEntry = { sftp, active: 0, evicted: false };
          shared.channels.push(entry);
          return entry;
        } catch (err) {
          if (session.generation === leaseGeneration) {
            session.pool.total = Math.max(0, session.pool.total - 1);
          }
          throw err;
        }
      })();
      shared.opening = opening;
      try {
        const entry = await opening;
        signal?.throwIfAborted();
        return makeLease(entry);
      } finally {
        if (shared.opening === opening) shared.opening = null;
      }
    }

    // All channel slots are currently held exclusively; wait for one.
    return this.acquireTransferChannel(sessionId, signal);
  }

  private releaseSharedTransferChannel(
    session: Session,
    entry: SharedChannelEntry,
    broken: boolean,
    leaseGeneration: number,
  ): void {
    entry.active = Math.max(0, entry.active - 1);
    if (leaseGeneration !== session.generation || session.closing || session.status !== "connected") {
      this.evictSharedChannel(session, entry, leaseGeneration);
      return;
    }
    if (broken || entry.evicted || this.closedChannels.has(entry.sftp)) {
      this.evictSharedChannel(session, entry, leaseGeneration);
      return;
    }
    // Hand an idle shared channel to a waiting exclusive caller so large-file
    // streams never starve behind metadata/small-file channels.
    if (entry.active === 0 && session.pool.waiters.length > 0) {
      const waiter = session.pool.waiters.shift()!;
      const shared = session.sharedPool;
      if (shared) {
        const idx = shared.channels.indexOf(entry);
        if (idx !== -1) shared.channels.splice(idx, 1);
      }
      entry.evicted = true;
      waiter.resolve(entry.sftp);
    }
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
    const session = this.mustGet(sessionId);
    if (session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    const leaseGeneration = session.generation;
    const lease = (sftp: SFTPWrapper): { sftp: SFTPWrapper; release: (broken?: boolean) => void } => ({
      sftp,
      release: onceRelease((broken) => this.releaseTransferChannel(session, sftp, broken, leaseGeneration)),
    });

    while (session.pool.free.length > 0) {
      const pooled = session.pool.free.pop()!;
      if (!this.closedChannels.has(pooled)) return lease(pooled);
      session.pool.total = Math.max(0, session.pool.total - 1);
    }

    if (session.pool.total < poolSizeFor(session.profile)) {
      session.pool.total++;
      try {
        const sftp = await boundedAcquire(
          new Promise<SFTPWrapper>((resolve, reject) => session.client!.sftp((err, ch) => (err ? reject(err) : resolve(ch)))),
          (channel) => channel.end(),
        );
        if (session.generation !== leaseGeneration || session.status !== "connected") {
          sftp.end();
          throw new Error("Connection replaced");
        }
        this.attachChannelClose(session, sftp, leaseGeneration);
        return lease(sftp);
      } catch (err) {
        if (session.generation === leaseGeneration) {
          session.pool.total = Math.max(0, session.pool.total - 1);
          for (const waiter of session.pool.waiters.splice(0)) waiter.reject(err as Error);
        }
        throw err;
      }
    }

    // Reclaim an idle shared channel before blocking in the exclusive waiter queue.
    const shared = session.sharedPool;
    if (shared) {
      const idleIdx = shared.channels.findIndex(
        (entry) => !entry.evicted && entry.active === 0 && !this.closedChannels.has(entry.sftp),
      );
      if (idleIdx !== -1) {
        const [reclaimed] = shared.channels.splice(idleIdx, 1);
        reclaimed.evicted = true;
        return lease(reclaimed.sftp);
      }
    }

    let waiter!: ChannelPool["waiters"][number];
    const onAbort = (): void => {
      const index = session.pool.waiters.indexOf(waiter);
      if (index !== -1) session.pool.waiters.splice(index, 1);
      const err = new Error("Transfer aborted");
      err.name = "AbortError";
      waiter.reject(err);
    };
    try {
      const pending = new Promise<SFTPWrapper>((resolve, reject) => {
        waiter = { resolve, reject };
        session.pool.waiters.push(waiter);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      const sftp = await boundedAcquire(pending, (channel) =>
        this.releaseTransferChannel(session, channel, true, leaseGeneration),
      );
      return lease(sftp);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      const index = session.pool.waiters.indexOf(waiter);
      if (index !== -1) session.pool.waiters.splice(index, 1);
    }
  }

  /** Lease an independent FTP control connection for one transfer/endpoint. */
  async acquireFtpClient(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ client: FtpClient; release: (broken?: boolean) => void }> {
    signal?.throwIfAborted();
    const session = this.mustGet(sessionId);
    if (protocolOf(session.profile) !== "ftp" && !ftpTlsMode(protocolOf(session.profile))) {
      throw new Error("Not an FTP session");
    }
    if (session.status !== "connected") {
      const err: NodeJS.ErrnoException = new Error("Not connected");
      err.code = "ENOTCONN";
      throw err;
    }
    const generation = session.generation;
    const makeLease = (client: FtpClient): { client: FtpClient; release: (broken?: boolean) => void } => ({
      client,
      release: onceRelease((broken) => this.releaseFtpClient(session, client, broken, generation)),
    });
    while (session.ftpPool.free.length > 0) {
      const pooled = session.ftpPool.free.pop()!;
      if (!pooled.closed) return makeLease(pooled);
      session.ftpPool.total = Math.max(0, session.ftpPool.total - 1);
    }

    if (session.ftpPool.total < poolSizeFor(session.profile)) {
      session.ftpPool.total++;
      try {
        const client = await boundedAcquire(this.openFtpClient(session.profile), (late) => late.close());
        if (session.generation !== generation || session.status !== "connected") {
          client.close();
          throw new Error("Connection replaced");
        }
        return makeLease(client);
      } catch (err) {
        if (session.generation === generation) {
          session.ftpPool.total = Math.max(0, session.ftpPool.total - 1);
          for (const waiter of session.ftpPool.waiters.splice(0)) waiter.reject(err as Error);
        }
        throw err;
      }
    }
    let waiter!: FtpPool["waiters"][number];
    const onAbort = (): void => {
      const index = session.ftpPool.waiters.indexOf(waiter);
      if (index !== -1) session.ftpPool.waiters.splice(index, 1);
      const err = new Error("Transfer aborted");
      err.name = "AbortError";
      waiter.reject(err);
    };
    try {
      const pending = new Promise<FtpClient>((resolve, reject) => {
        waiter = { resolve, reject };
        session.ftpPool.waiters.push(waiter);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
      const client = await boundedAcquire(pending, (late) => this.releaseFtpClient(session, late, true, generation));
      return makeLease(client);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      const index = session.ftpPool.waiters.indexOf(waiter);
      if (index !== -1) session.ftpPool.waiters.splice(index, 1);
    }
  }

  private releaseFtpClient(session: Session, client: FtpClient, broken: boolean, generation: number): void {
    if (generation !== session.generation || session.closing || session.status !== "connected") {
      client.close();
      return;
    }
    if (broken || client.closed) {
      client.close();
      session.ftpPool.total = Math.max(0, session.ftpPool.total - 1);
      for (const waiter of session.ftpPool.waiters.splice(0)) waiter.reject(new Error("FTP connection lost"));
      return;
    }
    const waiter = session.ftpPool.waiters.shift();
    if (waiter) waiter.resolve(client);
    else session.ftpPool.free.push(client);
  }

  private releaseTransferChannel(session: Session, sftp: SFTPWrapper, broken: boolean, leaseGeneration: number): void {
    if (leaseGeneration !== session.generation || session.closing || session.status !== "connected") {
      try {
        sftp.end();
      } catch {
        // already dead
      }
      return;
    }
    if (broken || this.closedChannels.has(sftp)) {
      session.pool.total = Math.max(0, session.pool.total - 1);
      for (const waiter of session.pool.waiters.splice(0)) waiter.reject(new Error("Channel closed"));
      try {
        sftp.end();
      } catch {
        // already dead
      }
      return;
    }
    const waiter = session.pool.waiters.shift();
    if (waiter) waiter.resolve(sftp);
    else session.pool.free.push(sftp);
  }
}
