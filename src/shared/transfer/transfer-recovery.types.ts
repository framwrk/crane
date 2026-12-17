import type { ConnectionProtocol } from "../sftp/sftp.types";
import type { TransferVerificationMode } from "./transfer.types";

/**
 * Format version of a transfer journal record. A record written by a newer
 * Crane has a higher number; this build lists it as unreadable and never
 * runs it.
 */
export const TRANSFER_JOURNAL_VERSION = 1;

/** Protocols whose jobs can be recovered after a restart (approved scope, 2026-12-15). */
export const RECOVERABLE_PROTOCOLS = ["sftp", "scp", "ftp", "ftps", "ftps-implicit"] as const;

export type RecoverableProtocol = (typeof RECOVERABLE_PROTOCOLS)[number];

/**
 * The connection-security policy a recovered job must reconnect under.
 * - sshHostKey: SFTP and SCP, checked against the stored host keys for host and port.
 * - plaintext: FTP, which has no server identity check.
 * - tls: FTPS, with the certificate check the favorite had when the job was saved.
 */
export type EndpointSecurityPolicy =
  { kind: "sshHostKey" } | { kind: "plaintext" } | { kind: "tls"; rejectUnauthorized: boolean };

/**
 * One side of a journaled job. A remote side names the saved favorite plus a
 * non-secret snapshot of what that favorite pointed at, so a later edit to
 * the favorite blocks recovery instead of redirecting it. Never holds a
 * secret, auth data, or a live session id.
 */
export type JournalEndpoint =
  | { kind: "local" }
  | {
      kind: "favorite";
      favoriteId: string;
      protocol: RecoverableProtocol;
      host: string;
      port: number;
      username: string;
      security: EndpointSecurityPolicy;
    };

/** Copy options resolved at enqueue, replayed unchanged on recovery. */
export interface JournalCopyOptions {
  verification: TransferVerificationMode;
}

/**
 * Lifecycle of a journaled job.
 * - enumerating: the manifest was not finished; recovery must scan again.
 * - active / suspended: the manifest is saved and work remains.
 * - cleanupPending: discarded, but owned staging files still need removing.
 * - completed / canceled: terminal; never offered for recovery.
 */
export type JournalJobState = "enumerating" | "active" | "suspended" | "cleanupPending" | "completed" | "canceled";

export type JournalFileKind = "file" | "dir";

/** Lifecycle of one manifest entry. canceled and skipped entries stay excluded from recovery. */
export type JournalFileState = "pending" | "copying" | "commitIntent" | "completed" | "skipped" | "failed" | "canceled";

/**
 * Why a job cannot be kept for the next launch. Resolved when it is queued.
 * - unsupportedProtocol: S3, SMB and WebDAV are outside the recovery scope.
 * - unsavedSession: a remote side is not a saved favorite.
 * - securityDiffers: the session's certificate check differs from its favorite's.
 * - sessionUnavailable: the session closed before the job could be bound.
 * - comparisonCopy: Compare Folders selections are not replayed.
 * - unsupportedOperation: moves, deletes and editor uploads are not recovered.
 */
export type TransferNotRecoverableReason =
  | { code: "unsupportedProtocol"; protocol: ConnectionProtocol }
  | { code: "unsavedSession" }
  | { code: "securityDiffers" }
  | { code: "sessionUnavailable" }
  | { code: "comparisonCopy" }
  | { code: "unsupportedOperation"; operation: "move" | "delete" | "editorUpload" };

/**
 * Why a saved job cannot be reviewed as recorded.
 * - favoriteMissing: its favorite was deleted.
 * - identityChanged: the favorite now points at another protocol, host, port or user.
 * - securityChanged: the favorite's certificate check changed.
 */
export interface RecoveryBlock {
  side: "source" | "destination";
  code: "favoriteMissing" | "identityChanged" | "securityChanged";
}

/** Recorded progress; unverified until reconciliation checks it. */
export interface RecordedProgress {
  totalFiles: number;
  completedFiles: number;
  totalBytes: number;
  completedBytes: number;
}

export interface InterruptedTransferDetails {
  id: string;
  state: JournalJobState;
  from: JournalEndpoint;
  to: JournalEndpoint;
  sourceBase: string;
  destDir: string;
  names: string[];
  options: JournalCopyOptions;
  progress: RecordedProgress;
  createdAt: number;
  updatedAt: number;
}

/**
 * A job left unfinished by an earlier run.
 * - reviewable: its endpoints still match; the user may review it.
 * - blocked: a favorite changed or disappeared; it cannot run as recorded.
 * - unreadable: the record is malformed or from a newer Crane; it can only be discarded.
 */
export type InterruptedTransfer =
  | ({ status: "reviewable" } & InterruptedTransferDetails)
  | ({ status: "blocked"; blocks: RecoveryBlock[] } & InterruptedTransferDetails)
  | { status: "unreadable"; id: string; reason: "malformed" | "newerVersion"; recordVersion: number | null };

export interface InterruptedTransferDiscardResult {
  /** False when owned staging files must be cleaned first; the record stays as cleanupPending. */
  removed: boolean;
}
