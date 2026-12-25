import type { ConnectProfile, ConnectionProtocol } from "@shared/sftp/sftp.types";
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from "@shared/prefs/prefs.constants";

export interface HostKeyDecisionInput {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
}

/** Resolve true to trust the presented host key. */
export type VerifyHostKey = (input: HostKeyDecisionInput) => Promise<boolean>;

/** Why a live connection is being closed. */
export type ConnectionEnding = "cancelled" | "disconnected" | "lost";

const ENDING_MESSAGES: Record<ConnectionEnding, string> = {
  cancelled: "Connection cancelled",
  disconnected: "Disconnected",
  lost: "Connection lost",
};

/** What anyone still waiting for a lease is rejected with. */
export function endingError(ending: ConnectionEnding): Error {
  return new Error(ENDING_MESSAGES[ending]);
}

/**
 * One protocol's live connection. A Session makes a new adapter for every dial
 * and is the only caller; it decides when to dial, retry, and give up, so an
 * adapter never tracks status or reconnects by itself.
 */
export interface ConnectionAdapter {
  /** Dial and sign in. Called once. */
  open(): Promise<void>;
  /** The folder to show first. Called after `open()` succeeds. */
  initialPath(): Promise<string>;
  /**
   * Release everything held right now. Can be called while `open()` is still
   * running, and is called again if it finishes or fails after that.
   */
  close(ending: ConnectionEnding): void;
  /**
   * Whether a failed operation means the connection dropped. Absent when only
   * the transport closing says so.
   */
  isDrop?(err: unknown): boolean;
}

export interface ConnectionContext {
  verifyHostKey: VerifyHostKey;
  /**
   * Report that the transport closed. Extra reports, and ones caused by
   * `close()`, are ignored. Don't call it from the adapter's constructor.
   */
  onDrop(): void;
}

export type ConnectionAdapterFactory = (profile: ConnectProfile, context: ConnectionContext) => ConnectionAdapter;

export function notConnected(): NodeJS.ErrnoException {
  return Object.assign(new Error("Not connected"), { code: "ENOTCONN" });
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

/** The Session's transfer streams plus one spare channel for metadata. */
export function poolSizeFor(profile: ConnectProfile): number {
  const requested = profile.concurrency ?? DEFAULT_CONCURRENCY;
  const streams = Number.isFinite(requested)
    ? Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(requested)))
    : DEFAULT_CONCURRENCY;
  return streams + 1;
}
