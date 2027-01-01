/**
 * Codes carried by update IPC errors. The renderer uses downloadRequired to
 * fall back to Available instead of trapping Ready with a file it cannot open.
 */
export const UPDATE_ERROR_CODES = {
  downloadRequired: "UPDATE_DOWNLOAD_REQUIRED",
  busy: "UPDATE_BUSY",
} as const;

export type UpdateErrorCode = (typeof UPDATE_ERROR_CODES)[keyof typeof UPDATE_ERROR_CODES];

/** A newer GitHub release, as surfaced by the update checker. */
export interface UpdateInfo {
  version: string;
  url: string;
  prerelease: boolean;
  /** Browser download URL of the release's file for this system; null when it has none. */
  downloadUrl: string | null;
  /** Markdown release body, published from CHANGELOG.md; null when the release has none. */
  notes: string | null;
}

/** Progress of the in-app update download, pushed main → renderer. */
export interface UpdateDownloadState {
  status: "downloading" | "done" | "error";
  version: string;
  receivedBytes: number;
  totalBytes: number;
  /** Set on done: where the file landed (Downloads). */
  path?: string;
  /** Set on error. */
  error?: string;
}
