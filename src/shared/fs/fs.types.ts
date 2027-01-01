export type EntryKind = "file" | "dir" | "symlink";

export interface Entry {
  name: string;
  /** Absolute path (local: platform path; remote: POSIX path). */
  path: string;
  kind: EntryKind;
  /** For symlinks: what the target is, so the UI knows whether to descend. */
  targetKind?: "file" | "dir" | "unknown";
  size: number;
  mtimeMs: number;
  /** POSIX mode bits (permissions only meaningful where the backend provides them). */
  mode: number;
  /** Dotfile or otherwise hidden by platform convention. */
  hidden: boolean;
}

export interface DirListing {
  path: string;
  entries: Entry[];
  /** Bytes available on the containing filesystem, when known. */
  availBytes: number | null;
}

export interface VolumeInfo {
  name: string;
  path: string;
  /** True for the boot volume: "/", or the drive Windows runs from. */
  isRoot: boolean;
  /** True for a USB drive or disc, where the system says so. */
  removable?: boolean;
}

export interface KnownFolders {
  home: string;
  desktop: string;
  documents: string;
  downloads: string;
  movies: string;
  music: string;
  pictures: string;
}

/** Which filesystem a folder-size request refers to. */
export type SizeTarget = { kind: "local" } | { kind: "sftp"; sessionId: string };

export type SortKey = "name" | "size" | "mtime";
export type SortDir = "asc" | "desc";

/** Raw bytes for an inspector preview; the renderer decides text vs image. */
export interface PreviewData {
  base64: string;
  totalSize: number;
  truncated: boolean;
}
