import type { ComparisonEntry, ComparisonObservation } from "./comparison.types";

/** A folder the copy needs on the destination, parent first. */
export interface PlannedDirectory {
  relPath: string;
  /** True when the comparison saw no folder there, so the copy creates it. */
  create: boolean;
}

/** One regular file to copy, with what each side looked like when compared. */
export interface PlannedFile {
  relPath: string;
  action: "create" | "replace";
  source: ComparisonObservation;
  /** Null for a create: the destination path must still be absent when the file is written. */
  destination: ComparisonObservation | null;
}

export interface ComparisonCopyPlan {
  dirs: PlannedDirectory[];
  files: PlannedFile[];
  filesCreated: number;
  filesReplaced: number;
  foldersCreated: number;
  totalBytes: number;
}

export type ComparisonPlanResult = { ok: true; plan: ComparisonCopyPlan } | { ok: false; message: string };

/** What copying a row would do, or null when the row cannot be copied. */
export function rowCopyAction(entry: ComparisonEntry): "create" | "replace" | null {
  const { source, destination } = entry;
  if (entry.classification === "source-only") {
    if (destination) return null;
    if (source?.kind === "file" || source?.kind === "dir") return "create";
    return null;
  }
  if (entry.classification === "changed" && source?.kind === "file" && destination?.kind === "file") return "replace";
  return null;
}

function parentOf(relPath: string): string {
  const slash = relPath.lastIndexOf("/");
  return slash === -1 ? "" : relPath.slice(0, slash);
}

function depth(relPath: string): number {
  return relPath.split("/").length;
}

/**
 * Turn selected row ids into the exact list of folders and files to copy.
 *
 * Only the selected rows are copied: a selected folder adds itself (even when
 * empty), never its children. Every file also needs its parent folders, which
 * must be folders the comparison saw on the source. Any id that is unknown or
 * not copyable refuses the whole selection instead of copying part of it.
 */
export function planComparisonCopy(entries: readonly ComparisonEntry[], selectedIds: readonly number[]): ComparisonPlanResult {
  const byPath = new Map<string, ComparisonEntry>();
  for (const entry of entries) byPath.set(entry.relPath, entry);

  const dirs = new Map<string, PlannedDirectory>();
  const files = new Map<string, PlannedFile>();
  const refuse = (message: string): ComparisonPlanResult => ({ ok: false, message });

  const needParents = (relPath: string): string | null => {
    for (let parent = parentOf(relPath); parent !== ""; parent = parentOf(parent)) {
      if (dirs.has(parent)) continue;
      const entry = byPath.get(parent);
      if (entry?.classification === "matched-directory" && entry.source?.kind === "dir" && entry.destination?.kind === "dir") {
        dirs.set(parent, { relPath: parent, create: false });
      } else if (entry && rowCopyAction(entry) === "create" && entry.source?.kind === "dir") {
        dirs.set(parent, { relPath: parent, create: true });
      } else {
        return `The folder above ${relPath} cannot be copied. Compare the folders again.`;
      }
    }
    return null;
  };

  for (const id of new Set(selectedIds)) {
    const entry = Number.isInteger(id) ? entries[id] : undefined;
    if (!entry || entry.id !== id) return refuse("The selection does not match this comparison. Compare the folders again.");
    const action = rowCopyAction(entry);
    if (!action) return refuse(`${entry.relPath} cannot be copied. Compare the folders again.`);
    const problem = needParents(entry.relPath);
    if (problem) return refuse(problem);
    if (entry.source!.kind === "dir") dirs.set(entry.relPath, { relPath: entry.relPath, create: true });
    else files.set(entry.relPath, { relPath: entry.relPath, action, source: entry.source!, destination: entry.destination });
  }

  const orderedDirs = [...dirs.values()].sort(
    (a, b) => depth(a.relPath) - depth(b.relPath) || (a.relPath < b.relPath ? -1 : 1),
  );
  const orderedFiles = [...files.values()].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return {
    ok: true,
    plan: {
      dirs: orderedDirs,
      files: orderedFiles,
      filesCreated: orderedFiles.filter((f) => f.action === "create").length,
      filesReplaced: orderedFiles.filter((f) => f.action === "replace").length,
      foldersCreated: orderedDirs.filter((d) => d.create).length,
      totalBytes: orderedFiles.reduce((sum, f) => sum + f.source.size, 0),
    },
  };
}
