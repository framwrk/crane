import type { TransferRecoveryStatus } from "./transfer-recovery.types";
export type EndpointRef = { kind: "local" } | { kind: "sftp"; sessionId: string };

export type TransferVerificationMode = "metadata" | "sha256";

export interface TransferVerificationProgress {
  relPath: string;
  /** Source and staged-destination bytes read in this pass, separate from copied bytes. */
  checkedBytes: number;
  totalBytes: number;
}

export interface TransferRequest {
  /** Resolved at enqueue time; retained when retrying this job. */
  verification?: TransferVerificationMode;
  from: EndpointRef;
  to: EndpointRef;
  /** Directory containing the selected items. */
  sourceBase: string;
  /** Selected item names within sourceBase. */
  names: string[];
  destDir: string;
}

/** "queued" waits for another job on the same server to release its session. */
export type TransferState = "queued" | "enumerating" | "waiting" | "running" | "paused" | "completed" | "failed" | "canceled";

export interface TransferError {
  relPath: string;
  message: string;
}

/** Throughput stats in bytes per second, shown when a transfer row is expanded. */
export interface TransferSpeedStats {
  /** Mean throughput while running. */
  averageBytesPerSec: number;
  /** Median of the one-second throughput samples. */
  medianBytesPerSec: number;
  /** Mean throughput over the trailing speed window. */
  recentAverageBytesPerSec: number;
  /** Median throughput over the trailing speed window. */
  recentMedianBytesPerSec: number;
}

/** One confirmed-throughput interval behind the expanded row's speed graph. */
export interface TransferSpeedPoint {
  /** Wall-clock time since the first sample, in milliseconds. */
  elapsedMs: number;
  /** Destination-confirmed throughput over this interval, in bytes per second. */
  bytesPerSec: number;
}

/** State of one selected item (file or folder) inside a transfer job. */
export type TransferItemState = "pending" | "running" | "paused" | "completed" | "skipped" | "failed" | "canceled";

/** Per-item progress so the transfer panel can show a row, bar, and stats per selection. */
export interface TransferItemSnapshot {
  /** Top-level selected name, relative to the job's source base. */
  name: string;
  state: TransferItemState;
  /** Paused by the user at the item level; the rest of the job can keep running. */
  paused: boolean;
  totalFiles: number;
  doneFiles: number;
  skippedFiles: number;
  skippedSymlinks: number;
  totalBytes: number;
  doneBytes: number;
  bytesPerSec: number;
  speedStats: TransferSpeedStats;
  /** Throughput over time, oldest first, for the expanded row's speed graph. */
  speedHistory: TransferSpeedPoint[];
  verifyingFiles?: TransferVerificationProgress[];
  startedAt?: number;
  finishedAt?: number;
  /** First error for this item, if it failed. */
  error?: string;
}

export interface TransferJobSnapshot {
  verification?: TransferVerificationMode;
  id: string;
  state: TransferState;
  /** Direction of the transfer, for the row glyph. */
  direction: "upload" | "download" | "remote" | "copy";
  /** True when paused by a connection drop rather than the user. */
  autoPaused: boolean;
  label: string;
  /** When the job was enqueued, in epoch milliseconds. */
  startedAt: number;
  /** When the job reached a terminal state, so elapsed time stays fixed. */
  finishedAt?: number;
  /** Destination endpoint, so a pane can tell whether a job writes into it. */
  to: EndpointRef;
  destDir: string;
  totalFiles: number;
  doneFiles: number;
  skippedFiles: number;
  skippedSymlinks: number;
  totalBytes: number;
  doneBytes: number;
  bytesPerSec: number;
  speedStats: TransferSpeedStats;
  /** Throughput over time, oldest first, for the expanded row's speed graph. */
  speedHistory: TransferSpeedPoint[];
  verifyingFiles?: TransferVerificationProgress[];
  /** Relative paths currently in flight. */
  currentFiles: string[];
  errors: TransferError[];
  /** One entry per selected item, in selection order. */
  items: TransferItemSnapshot[];
  /**
   * Set when the job copies rows chosen in Compare Folders. Such a job copies
   * exactly the approved files, so a failure is fixed by comparing again.
   */
  fromComparison?: true;
  /** The agent that queued this job; absent when the user did. */
  startedBy?: string;
  /**
   * Whether quitting keeps this job for the next launch. Absent when the
   * "Keep unfinished transfers for next launch" setting was off at enqueue.
   */
  recovery?: TransferRecoveryStatus;
  /** Stopped by quit and saved for the next launch rather than canceled. */
  suspended?: true;
}

export type ConflictAction = "replace" | "skip" | "keepBoth";

export interface ConflictPrompt {
  jobId: string;
  relPath: string;
  source: { size: number; mtimeMs: number };
  dest: { size: number; mtimeMs: number };
  /** Undecided conflicts left in this job, including this one. */
  remaining: number;
}
