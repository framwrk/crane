import type { AppState, ComparisonDialogRequest, ComparisonDialogSide, PaneId, PaneState } from "../store/pane.store";
import type {
  ComparisonClassification,
  ComparisonEntry,
  ComparisonObservation,
  ComparisonRequest,
  ComparisonUnknownReason,
} from "@shared/comparison/comparison.types";
import { comparisonUnsupportedReason, rootOverlap } from "@shared/comparison/comparison.utils";
import type { ComparisonCopyPlan } from "@shared/comparison/comparison-plan";
import type { ContextMenuItem } from "@shared/ipc/ipc.types";
import { endpointText } from "./bookmark.utils";
import { formatBytes } from "./format.utils";
import { paneHostLabel } from "./pane-host.utils";
import { platform } from "@shared/platform/platform.utils";

export const COMPARE_FOLDERS_LABEL = "Compare Folders…";

const NEEDS_TWO_PANES = "Open a folder in both panes to compare them.";

function otherPaneId(id: PaneId): PaneId {
  return id === "left" ? "right" : "left";
}

function paneName(id: PaneId): string {
  return id === "left" ? "left pane" : "right pane";
}

/** Why one pane's folder cannot be compared, or null when it can. */
function paneProblem(id: PaneId, pane: PaneState): string | null {
  const backend = pane.backend;
  if (backend.kind === "none") return NEEDS_TWO_PANES;
  if (backend.kind === "sftp") {
    const unsupported = comparisonUnsupportedReason(backend.protocol);
    if (unsupported) return unsupported;
    if (backend.status !== "connected") return `Reconnect the ${paneName(id)} to compare folders.`;
  }
  if (!pane.cwd) return `The ${paneName(id)} has no folder listed yet.`;
  if (pane.loading) return `The ${paneName(id)} is still loading.`;
  if (pane.error) return `The ${paneName(id)} folder could not be listed.`;
  return null;
}

function sideFor(id: PaneId, state: AppState): ComparisonDialogSide {
  const pane = state.panes[id];
  const backend = pane.backend;
  if (backend.kind !== "sftp") return { paneId: id, path: pane.cwd, ref: { kind: "local" }, name: platform.computerLabel };
  const favorite = backend.favoriteId ? state.favorites.find((f) => f.id === backend.favoriteId) : undefined;
  return {
    paneId: id,
    path: pane.cwd,
    ref: { kind: "sftp", sessionId: backend.sessionId },
    name: favorite?.name ?? paneHostLabel(backend.host, { bucket: backend.s3?.bucket, share: backend.smbShare }),
    detail: endpointText(backend.identity),
  };
}

/** True when both panes read the same filesystem, as the comparison service decides it. */
function sameFilesystem(a: PaneState, b: PaneState): boolean {
  if (a.backend.kind === "local" && b.backend.kind === "local") return true;
  if (a.backend.kind === "sftp" && b.backend.kind === "sftp") {
    return a.backend.host.toLowerCase() === b.backend.host.toLowerCase();
  }
  return false;
}

/**
 * The dialog request for "Compare Folders…" from a pane, or why it is not
 * available. The invoking pane starts as the source.
 */
export function comparisonRequestForPane(
  paneId: PaneId,
  state: AppState,
): { request: ComparisonDialogRequest } | { reason: string } {
  const other = otherPaneId(paneId);
  if (state.panes.left.backend.kind === "none" || state.panes.right.backend.kind === "none") {
    return { reason: NEEDS_TWO_PANES };
  }
  for (const id of [paneId, other]) {
    const problem = paneProblem(id, state.panes[id]);
    if (problem) return { reason: problem };
  }
  const left = state.panes.left;
  const right = state.panes.right;
  if (sameFilesystem(left, right)) {
    const overlap = rootOverlap(left.cwd, right.cwd);
    if (overlap === "same") return { reason: "Both panes show the same folder." };
    if (overlap === "nested") return { reason: "One folder is inside the other, so they cannot be compared." };
  }
  return { request: { left: sideFor("left", state), right: sideFor("right", state), initialSource: paneId } };
}

/** The menu item for a pane's More menu and background context menu. */
export function compareFoldersMenuItem(paneId: PaneId, state: AppState): ContextMenuItem {
  const result = comparisonRequestForPane(paneId, state);
  if ("request" in result) return { id: "compare", label: COMPARE_FOLDERS_LABEL };
  return { id: "compare", label: COMPARE_FOLDERS_LABEL, enabled: false, sublabel: result.reason, toolTip: result.reason };
}

/**
 * True while both panes still show the endpoints and folders a comparison was
 * opened for. Once a pane connects elsewhere, disconnects, or moves, the
 * comparison describes folders that are no longer on screen.
 */
export function comparisonPanesMatch(request: ComparisonDialogRequest, state: AppState): boolean {
  return (["left", "right"] as const).every((id) => {
    const side = request[id];
    const pane = state.panes[id];
    if (pane.cwd !== side.path) return false;
    const backend = pane.backend;
    if (side.ref.kind === "local") return backend.kind === "local";
    return backend.kind === "sftp" && backend.sessionId === side.ref.sessionId && backend.status === "connected";
  });
}

/** Source and destination for a direction; the service compares one way only. */
export function comparisonSides(
  request: ComparisonDialogRequest,
  source: PaneId,
): { source: ComparisonDialogSide; destination: ComparisonDialogSide } {
  return source === "left"
    ? { source: request.left, destination: request.right }
    : { source: request.right, destination: request.left };
}

export function comparisonStartRequest(request: ComparisonDialogRequest, source: PaneId): ComparisonRequest {
  const sides = comparisonSides(request, source);
  return {
    source: { ref: sides.source.ref, path: sides.source.path },
    destination: { ref: sides.destination.ref, path: sides.destination.path },
  };
}

const NUMBER = new Intl.NumberFormat();

function countText(n: number, one: string, many: string): string {
  return `${NUMBER.format(n)} ${n === 1 ? one : many}`;
}

/** The confirmation summary: what the copy creates and replaces. It never removes anything. */
export function confirmationLines(plan: ComparisonCopyPlan): string[] {
  const lines = [
    `${countText(plan.filesCreated, "file", "files")} created`,
    `${countText(plan.filesReplaced, "file", "files")} replaced`,
  ];
  if (plan.foldersCreated > 0) lines.push(`${countText(plan.foldersCreated, "folder", "folders")} created`);
  lines.push(`${formatBytes(plan.totalBytes)} in total`);
  return lines;
}

// ── Review model ───────────────────────────────────────────────────────────

/** What the review lets the user do with a row. */
export type RowAction = "copy" | "replace" | "blocked" | "none";

/**
 * - `copy`: a source-only file or folder; selected by default.
 * - `replace`: a changed file; never selected by default, so replacing is a visible choice.
 * - `blocked`: type conflicts, symlinks, and scan errors; never selectable.
 * - `none`: nothing to copy (destination-only, same metadata, folder in both).
 */
export function rowAction(entry: ComparisonEntry): RowAction {
  switch (entry.classification) {
    case "source-only":
      return entry.source?.kind === "file" || entry.source?.kind === "dir" ? "copy" : "blocked";
    case "changed":
      return entry.source?.kind === "file" && entry.destination?.kind === "file" ? "replace" : "blocked";
    case "type-conflict":
    case "symlink":
    case "unknown":
      return "blocked";
    default:
      return "none";
  }
}

export function isSelectable(entry: ComparisonEntry): boolean {
  const action = rowAction(entry);
  return action === "copy" || action === "replace";
}

export interface ReviewModel {
  /** Rows in discovery order; `rows[i].id === i`. */
  readonly rows: readonly ComparisonEntry[];
  readonly selected: ReadonlySet<number>;
  /** relPath → id, for parent lookups. Grows with rows. */
  readonly byPath: ReadonlyMap<string, number>;
}

export function emptyReview(): ReviewModel {
  return { rows: [], selected: new Set(), byPath: new Map() };
}

function parentPath(relPath: string): string | null {
  const slash = relPath.lastIndexOf("/");
  return slash < 0 ? null : relPath.slice(0, slash);
}

/** The id of the row for the parent folder, when the comparison produced one. */
function parentId(model: ReviewModel, entry: ComparisonEntry): number | null {
  const parent = parentPath(entry.relPath);
  return parent === null ? null : (model.byPath.get(parent) ?? null);
}

/**
 * Append newly fetched rows, selecting source-only files and folders by
 * default. A row under a source-only folder the user already deselected stays
 * unselected, so a growing scan never re-selects what the user turned off.
 */
export function appendRows(model: ReviewModel, entries: readonly ComparisonEntry[]): ReviewModel {
  if (entries.length === 0) return model;
  const rows = [...model.rows];
  const selected = new Set(model.selected);
  const byPath = new Map(model.byPath);
  const next: ReviewModel = { rows, selected, byPath };
  for (const entry of entries) {
    if (entry.id !== rows.length) continue; // Already have it, or a gap: the fetch loop re-reads from rows.length.
    rows.push(entry);
    byPath.set(entry.relPath, entry.id);
    if (rowAction(entry) !== "copy") continue;
    const parent = parentId(next, entry);
    if (parent !== null && rowAction(rows[parent]) === "copy" && !selected.has(parent)) continue;
    selected.add(entry.id);
  }
  return next;
}

function isUnder(relPath: string, dir: string): boolean {
  return relPath.startsWith(`${dir}/`);
}

/**
 * Toggle one row. Turning a source-only folder off or on carries its
 * source-only contents with it; turning a row on also turns on the source-only
 * folders it would be copied into. Blocked and no-action rows never change.
 */
export function toggleRow(model: ReviewModel, id: number): ReviewModel {
  const entry = model.rows[id];
  if (!entry || !isSelectable(entry)) return model;
  const selected = new Set(model.selected);
  const on = !selected.has(id);
  if (on) selected.add(id);
  else selected.delete(id);
  if (rowAction(entry) === "copy" && entry.source?.kind === "dir") {
    for (const row of model.rows) {
      if (rowAction(row) !== "copy" || !isUnder(row.relPath, entry.relPath)) continue;
      if (on) selected.add(row.id);
      else selected.delete(row.id);
    }
  }
  if (on) {
    let parent = parentId(model, entry);
    while (parent !== null) {
      const row = model.rows[parent];
      if (!row || rowAction(row) !== "copy") break;
      selected.add(parent);
      parent = parentId(model, row);
    }
  }
  return { ...model, selected };
}

// ── Filters and sorting: visibility only ──────────────────────────────────

export type ReviewFilter = "copy" | "replace" | "blocked" | "destination-only" | "same";

export const REVIEW_FILTERS: readonly { id: ReviewFilter; label: string }[] = [
  { id: "copy", label: "Only in Source" },
  { id: "replace", label: "Changed" },
  { id: "blocked", label: "Blocked" },
  { id: "destination-only", label: "Only in Destination" },
  { id: "same", label: "Same" },
];

export function rowFilter(entry: ComparisonEntry): ReviewFilter {
  const action = rowAction(entry);
  if (action === "copy" || action === "replace" || action === "blocked") return action;
  return entry.classification === "destination-only" ? "destination-only" : "same";
}

export type ReviewSortKey = "path" | "classification" | "sourceSize" | "sourceTime" | "destinationSize" | "destinationTime";

export interface ReviewSort {
  key: ReviewSortKey;
  dir: "asc" | "desc";
}

const pathCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function observationValue(obs: ComparisonObservation | null, field: "size" | "time"): number {
  if (!obs) return -1;
  if (field === "size") return obs.kind === "file" ? obs.size : -1;
  return obs.mtimeMs ?? -1;
}

const CLASSIFICATION_ORDER: Record<ComparisonClassification, number> = {
  "source-only": 0,
  changed: 1,
  "type-conflict": 2,
  symlink: 3,
  unknown: 4,
  "destination-only": 5,
  "same-metadata": 6,
  "matched-directory": 7,
};

function compareRows(a: ComparisonEntry, b: ComparisonEntry, key: ReviewSortKey): number {
  switch (key) {
    case "path":
      return pathCollator.compare(a.relPath, b.relPath);
    case "classification":
      return CLASSIFICATION_ORDER[a.classification] - CLASSIFICATION_ORDER[b.classification];
    case "sourceSize":
      return observationValue(a.source, "size") - observationValue(b.source, "size");
    case "sourceTime":
      return observationValue(a.source, "time") - observationValue(b.source, "time");
    case "destinationSize":
      return observationValue(a.destination, "size") - observationValue(b.destination, "size");
    case "destinationTime":
      return observationValue(a.destination, "time") - observationValue(b.destination, "time");
  }
}

/**
 * Rows to show, filtered and sorted. Only visibility changes: the selection is
 * keyed by row id, so hiding or reordering rows never selects or clears one.
 */
export function visibleRows(
  rows: readonly ComparisonEntry[],
  hidden: ReadonlySet<ReviewFilter>,
  sort: ReviewSort,
): ComparisonEntry[] {
  const out = hidden.size === 0 ? [...rows] : rows.filter((row) => !hidden.has(rowFilter(row)));
  const sign = sort.dir === "asc" ? 1 : -1;
  out.sort((a, b) => sign * compareRows(a, b, sort.key) || sign * pathCollator.compare(a.relPath, b.relPath) || a.id - b.id);
  return out;
}

export interface SelectionCounts {
  selected: number;
  /** Selected rows the current filters hide. */
  selectedHidden: number;
  copy: number;
  replace: number;
}

export function selectionCounts(model: ReviewModel, hidden: ReadonlySet<ReviewFilter>): SelectionCounts {
  let selectedHidden = 0;
  let copy = 0;
  let replace = 0;
  for (const id of model.selected) {
    const row = model.rows[id];
    if (!row) continue;
    if (hidden.has(rowFilter(row))) selectedHidden++;
    if (rowAction(row) === "replace") replace++;
    else copy++;
  }
  return { selected: model.selected.size, selectedHidden, copy, replace };
}

// ── Labels ─────────────────────────────────────────────────────────────────

const UNKNOWN_LABELS: Record<ComparisonUnknownReason, string> = {
  "permission-denied": "Permission denied",
  "read-failed": "Could not read",
  "not-found": "Vanished during scan",
  "changed-during-scan": "Changed during scan",
  "missing-timestamp": "No modification time",
  "invalid-name": "Unsafe name",
  "name-collision": "Name collision",
  "special-file": "Special file",
};

export function classificationLabel(entry: ComparisonEntry): string {
  switch (entry.classification) {
    case "source-only":
      return entry.source?.kind === "dir" ? "Folder only in source" : "Only in source";
    case "destination-only":
      return "Only in destination";
    case "same-metadata":
      return "Same size and time";
    case "changed":
      return "Changed";
    case "matched-directory":
      return "Folder in both";
    case "type-conflict":
      return "File vs. folder";
    case "symlink":
      return "Symbolic link";
    case "unknown":
      return entry.reason ? UNKNOWN_LABELS[entry.reason] : "Unknown";
  }
}
