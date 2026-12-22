import type { DirListing, Entry } from "@shared/fs/fs.types";
import type { SessionManager } from "../sftp/session-manager";

export const DEFAULT_BROWSE_TIMEOUT_MS = 20_000;

/**
 * One protocol's file operations, bound to one Session. Paths are absolute.
 * Only RemoteFiles holds adapters; everything else goes through it.
 */
export interface RemoteFileAdapter {
  list(dirPath: string): Promise<DirListing>;
  stat(p: string): Promise<Entry>;
  /** Up to maxBytes from the start of a file. */
  readBytes(p: string, maxBytes: number): Promise<Buffer>;
  mkdir(p: string): Promise<void>;
  /** Refuses to overwrite an existing destination. */
  rename(from: string, to: string): Promise<void>;
  /** Recursive delete. Symlinks are removed, never followed. */
  remove(p: string): Promise<void>;
  /** Absent when the protocol has no editable permissions. */
  chmod?(p: string, mode: number): Promise<void>;
  /** Total bytes of the files below p, never following symlinks. */
  folderSize(p: string): Promise<number>;
}

export type RemoteFileAdapterFactory = (sessions: SessionManager, sessionId: string, timeoutMs: number) => RemoteFileAdapter;
