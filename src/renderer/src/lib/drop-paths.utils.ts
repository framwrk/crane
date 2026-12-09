import type { PaneState } from "@/store/pane.store";
import { localPath } from "@shared/path/path.utils";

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
    if (!path || path === "." || path === "/") continue;

    if (destIsLocal) {
      const prefix = path.endsWith("/") ? path : `${path}/`;
      if (destination === path || destination.startsWith(prefix)) {
        skippedSelf.push(path);
        continue;
      }
    }

    const sourceBase = localPath.dirname(path);
    const name = localPath.basename(path);
    if (!name || name === "/") continue;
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
