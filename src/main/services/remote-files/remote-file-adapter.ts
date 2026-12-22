import type { DirListing, Entry } from "@shared/fs/fs.types";
import type { SessionManager } from "../sftp/session-manager";

export const DEFAULT_BROWSE_TIMEOUT_MS = 20_000;

/**
 * One protocol's file operations, bound to one Session. Paths are absolute.
 * Only RemoteFiles holds adapters; everything else goes through it.
 *
 * Failures carry a standard code (ENOENT, EACCES, EEXIST, …) when the server
 * says enough to tell. docs/remote-files.md has the full contract and its
 * exceptions; test-server/remote-files.test.ts runs it against every adapter.
 */
export interface RemoteFileAdapter {
  /** Fails when the folder is missing or unreadable. Links report their target's size. */
  list(dirPath: string): Promise<DirListing>;
  stat(p: string): Promise<Entry>;
  /** Up to maxBytes from the start of a file. */
  readBytes(p: string, maxBytes: number): Promise<Buffer>;
  /** Creates one folder. Fails when p exists or its parent doesn't. */
  mkdir(p: string): Promise<void>;
  /** Refuses to overwrite an existing destination. */
  rename(from: string, to: string): Promise<void>;
  /** Recursive delete. Symlinks are removed, never followed. */
  remove(p: string): Promise<void>;
  /** Absent when the protocol has no editable permissions. */
  chmod?(p: string, mode: number): Promise<void>;
  /**
   * Total bytes below p. Symlinks count at their own size and are never
   * followed. Unreadable subfolders add nothing; an unreadable p fails.
   */
  folderSize(p: string): Promise<number>;
}

export type RemoteFileAdapterFactory = (sessions: SessionManager, sessionId: string, timeoutMs: number) => RemoteFileAdapter;
