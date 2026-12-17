import type { ConnectionProtocol } from "../sftp/sftp.types";
import type { EndpointRef } from "../transfer/transfer.types";

/** One folder taking part in a comparison: which filesystem and which absolute path. */
export interface ComparisonSide {
  ref: EndpointRef;
  path: string;
}

/** The user picks the direction; nothing is inferred from modification times. */
export interface ComparisonRequest {
  source: ComparisonSide;
  destination: ComparisonSide;
}

/**
 * Where one relative path stands between source and destination.
 *
 * - `same-metadata`: both regular files with equal size and modification time.
 *   This is not a claim that the contents are identical.
 * - `changed`: both regular files whose size or modification time differ.
 * - `matched-directory`: a directory on both sides; its children have their own rows.
 * - `type-conflict`: a file on one side and a directory on the other.
 * - `symlink`: a symbolic link on either side. Links are never followed.
 * - `unknown`: the scan could not classify the path; see `reason`.
 */
export type ComparisonClassification =
  | "source-only"
  | "destination-only"
  | "same-metadata"
  | "changed"
  | "matched-directory"
  | "type-conflict"
  | "symlink"
  | "unknown";

/** Why a path is `unknown`. Not-found and access failures stay distinct. */
export type ComparisonUnknownReason =
  /** The server refused access to the path. */
  | "permission-denied"
  /** A network, protocol, or other read failure. Not evidence that the path is absent. */
  | "read-failed"
  /** The path was listed by its parent and then vanished. */
  | "not-found"
  /** The folder changed while it was being listed. */
  | "changed-during-scan"
  /** Equal sizes but at least one side has no usable modification time. */
  | "missing-timestamp"
  /** The name cannot be a safe relative path segment. */
  | "invalid-name"
  /** Names that differ only by case or Unicode form; a destination may not tell them apart. */
  | "name-collision"
  /** A device, socket, FIFO, or other non-regular file. */
  | "special-file";

export type ComparisonNodeKind = "file" | "dir" | "symlink" | "special";

/** What one side reported for a path. */
export interface ComparisonObservation {
  kind: ComparisonNodeKind;
  size: number;
  /** Null when the server reported no usable modification time. */
  mtimeMs: number | null;
  /** Granularity of mtimeMs on this side, in milliseconds. */
  timePrecisionMs: number;
}

export interface ComparisonEntry {
  /** Stable within one comparison; later steps select rows by id. */
  id: number;
  /** POSIX path relative to both roots, without a leading slash. */
  relPath: string;
  classification: ComparisonClassification;
  source: ComparisonObservation | null;
  destination: ComparisonObservation | null;
  /** Present only when classification is `unknown`. */
  reason?: ComparisonUnknownReason;
  /** Human-readable detail for an unknown row. */
  message?: string;
}

/**
 * - `scanning`: still reading.
 * - `complete`: every reachable path was examined. The only executable status.
 * - `canceled` / `disconnected` / `failed`: final and never executable.
 */
export type ComparisonStatus = "scanning" | "complete" | "canceled" | "disconnected" | "failed";

export interface ComparisonSummary {
  comparisonId: string;
  status: ComparisonStatus;
  /** True only for a complete scan that has not been released. */
  executable: boolean;
  /** Paths examined so far across both sides. */
  examined: number;
  /** Rows produced so far. */
  total: number;
  counts: Record<ComparisonClassification, number>;
  /** Crane staging files (PART_SUFFIX) left out of the comparison, per side. */
  excludedStaging: { source: number; destination: number };
  /** Hidden entries are always compared, whatever the browsing preference. */
  includesHidden: true;
  /** Symbolic links are reported, never followed. */
  followsSymlinks: false;
  /**
   * Coarsest modification-time granularity used for a file comparison, in
   * milliseconds. Above 1000 means some times were only known to the minute.
   */
  timePrecisionMs: number;
  /** Set when status is `failed`, `disconnected`, or `canceled`. */
  error?: string;
}

export interface ComparisonPage {
  comparisonId: string;
  status: ComparisonStatus;
  offset: number;
  /** Rows available when the page was read. Grows while scanning. */
  total: number;
  entries: ComparisonEntry[];
}

/** Why a comparison was refused before any scan started. */
export type ComparisonRefusalReason =
  "unsupported-protocol" | "same-folder" | "overlapping-folders" | "invalid-path" | "root-unavailable" | "not-connected";

export interface ComparisonRefusal {
  ok: false;
  reason: ComparisonRefusalReason;
  /** Ready to show in the UI. */
  message: string;
  /** Which side caused the refusal, when only one did. */
  side?: "source" | "destination";
  /** For `unsupported-protocol`. */
  protocol?: ConnectionProtocol;
}

export type ComparisonStartResult = { ok: true; summary: ComparisonSummary } | ComparisonRefusal;

/**
 * Copy the selected rows of a finished comparison. The renderer names rows by
 * id only; the main process works out every path from its own records.
 */
export interface ComparisonExecuteRequest {
  comparisonId: string;
  /** The direction the user reviewed. Refused unless it matches the comparison. */
  direction: ComparisonRequest;
  rowIds: number[];
}

export type ComparisonExecuteResult =
  | {
      ok: true;
      jobId: string;
      filesCreated: number;
      filesReplaced: number;
      foldersCreated: number;
      totalBytes: number;
    }
  | { ok: false; message: string };
