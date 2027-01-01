import { localPath, remotePath } from "@shared/path/path.utils";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { PaneState } from "@/store/pane.store";

type FinderDropPane = Pick<PaneState, "view" | "backend" | "cwd" | "loading" | "error">;

/** A pane takes Finder files only while it shows a live, connected listing. */
export function canAcceptFinderDrop(pane: FinderDropPane): boolean {
  return (
    pane.view !== "terminal" &&
    pane.backend.kind !== "none" &&
    pane.cwd !== "" &&
    !pane.loading &&
    pane.error === null &&
    (pane.backend.kind !== "sftp" || pane.backend.status === "connected")
  );
}

export interface FinderDropGroup {
  sourceBase: string;
  names: string[];
}

export interface FinderDropPlan {
  groups: FinderDropGroup[];
  skippedSelf: string[];
  /** Paths silently ignored because they already live in the destination. */
  skippedSameFolder: string[];
}

/**
 * Group absolute Finder paths by their parent folder. Local targets follow the
 * in-app drag rules: same-folder drops are ignored and a folder dropped into
 * itself is reported. Remote targets never skip; the server gets the copy.
 */
export function planFinderDrop(paths: string[], destDir: string, destIsLocal: boolean): FinderDropPlan {
  const destination = localPath.normalize(destDir);
  const groups = new Map<string, string[]>();
  const skippedSelf: string[] = [];
  const skippedSameFolder: string[] = [];

  for (const raw of paths) {
    const path = localPath.normalize(raw);
    if (!path || path === "." || localPath.isRoot(path)) continue;

    if (destIsLocal) {
      const prefix = path.endsWith("/") ? path : `${path}/`;
      if (destination === path || destination.startsWith(prefix)) {
        skippedSelf.push(path);
        continue;
      }
    }

    const sourceBase = localPath.dirname(path);
    const name = localPath.basename(path);
    if (!name) continue;
    if (destIsLocal && sourceBase === destination) {
      skippedSameFolder.push(path);
      continue;
    }

    const names = groups.get(sourceBase) ?? [];
    if (!names.includes(name)) names.push(name);
    groups.set(sourceBase, names);
  }

  return {
    groups: [...groups].map(([sourceBase, names]) => ({ sourceBase, names })),
    skippedSelf,
    skippedSameFolder,
  };
}

function sameEndpoint(a: EndpointRef, b: EndpointRef): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "local" || (b.kind === "sftp" && a.sessionId === b.sessionId);
}

/**
 * Reject an in-app pane drop when source and destination are on the same
 * endpoint and the target is the source folder itself or any dragged item
 * (or a descendant of one).
 */
export function isBlockedPaneDrop(args: {
  from: EndpointRef;
  to: EndpointRef;
  sourceBase: string;
  names: readonly string[];
  destDir: string;
}): boolean {
  if (!sameEndpoint(args.from, args.to)) return false;
  const pathLib = args.from.kind === "local" ? localPath : remotePath;
  const sourceBase = pathLib.normalize(args.sourceBase);
  const destDir = pathLib.normalize(args.destDir);
  if (sourceBase === destDir) return true;
  for (const name of args.names) {
    const srcPath = pathLib.normalize(pathLib.join(sourceBase, name));
    const prefix = srcPath.endsWith("/") ? srcPath : `${srcPath}/`;
    if (destDir === srcPath || destDir.startsWith(prefix)) return true;
  }
  return false;
}
