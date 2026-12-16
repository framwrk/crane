import type { ConnectionIdentity } from "../sftp/sftp.types";

/** Where a bookmarked folder lives: this Mac, or a saved remote connection. */
export type BookmarkLocation = "local" | "remote";

/**
 * Whether a bookmark can be opened as saved.
 * - favoriteMissing: its favorite was deleted; remove or reassign it.
 * - identityChanged: the favorite now points at a different endpoint
 *   (protocol, host, port, username, S3 bucket/prefix, SMB share, WebDAV
 *   root); reassign it before connecting.
 */
export type BookmarkStatus = "available" | "favoriteMissing" | "identityChanged";

export interface Bookmark {
  id: string;
  label: string;
  location: BookmarkLocation;
  /** Absolute pane path; for S3, relative to the favorite's starting prefix. */
  path: string;
  /** Remote only: the saved favorite this bookmark connects through. */
  favoriteId?: string;
  /** Remote only: non-secret identity of the favorite when bookmarked. */
  endpoint?: ConnectionIdentity;
  /** S3 only: bucket-absolute key prefix without slashes at either end; "" is the bucket root. */
  s3KeyPrefix?: string;
  status: BookmarkStatus;
  sortOrder: number;
  createdAt: number;
}

/** Renderer → main payload for a new bookmark; the endpoint is derived in main. */
export interface BookmarkInput {
  label: string;
  location: BookmarkLocation;
  path: string;
  /** Required for remote bookmarks, absent for local ones. */
  favoriteId?: string;
}

export interface BookmarkAddResult {
  bookmark: Bookmark;
  /** False when the same target was already bookmarked; that bookmark is returned unchanged. */
  created: boolean;
}
