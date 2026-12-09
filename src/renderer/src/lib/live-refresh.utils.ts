/** Pure helpers behind live refresh: which panes a transfer update touches,
 *  whether two listings are identical enough to skip a re-render, and when a
 *  listing change should scroll the focused row back into view. */
import type { EndpointRef, TransferItemState, TransferJobSnapshot } from "@shared/transfer/transfer.types";
import type { PaneBackend, PaneId } from "../store/pane.store";
import type { Entry } from "@shared/fs/fs.types";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";

export interface PaneTarget {
  id: PaneId;
  backend: PaneBackend;
  cwd: string;
}

/** Last seen progress of one selected item, so only real changes refresh. */
export interface TrackedItem {
  state: TransferItemState;
  doneFiles: number;
}

const ITEM_TERMINAL_STATES: readonly TransferItemState[] = ["completed", "skipped", "failed", "canceled"];

export function endpointMatches(to: EndpointRef, backend: PaneBackend): boolean {
  if (to.kind === "local") return backend.kind === "local";
  return backend.kind === "sftp" && backend.sessionId === to.sessionId;
}

export function isInside(cwd: string, dir: string): boolean {
  const base = dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  return cwd === base || cwd.startsWith(base === "/" ? "/" : `${base}/`);
}

function joinPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir.replace(/\/$/, "")}/${name}`;
}

/**
 * `now`: panes showing the destination folder, or a folder inside it, where an
 * item reached a terminal state since the previous snapshot.
 * `throttled`: panes inside a folder that is still being copied and made
 * progress since the previous snapshot, bounded by the pane's own 2 s interval.
 */
export function liveRefreshTargets(
  prev: ReadonlyMap<string, TrackedItem> | undefined,
  next: TransferJobSnapshot,
  panes: readonly PaneTarget[],
): { now: PaneId[]; throttled: PaneId[] } {
  const now: PaneId[] = [];
  const throttled: PaneId[] = [];
  if (prev) {
    for (const item of next.items) {
      const was = prev.get(item.name);
      if (!was || ITEM_TERMINAL_STATES.includes(was.state)) continue;
      if (!ITEM_TERMINAL_STATES.includes(item.state)) continue;
      const itemDir = joinPath(next.destDir, item.name);
      for (const pane of panes) {
        if (now.includes(pane.id)) continue;
        if (!endpointMatches(next.to, pane.backend)) continue;
        // A folder item lands file by file: panes browsed inside it fill in too.
        if (pane.cwd === next.destDir || isInside(pane.cwd, itemDir)) now.push(pane.id);
      }
    }
  }

  for (const item of next.items) {
    if (item.state !== "running") continue;
    const was = prev?.get(item.name);
    if (!was || item.doneFiles <= was.doneFiles) continue;
    const dir = joinPath(next.destDir, item.name);
    for (const pane of panes) {
      if (throttled.includes(pane.id)) continue;
      if (endpointMatches(next.to, pane.backend) && isInside(pane.cwd, dir)) throttled.push(pane.id);
    }
  }
  return { now, throttled };
}

function isStaging(entry: Entry): boolean {
  return entry.name.endsWith(PART_SUFFIX);
}

/** True when two listings show the same rows and metadata (in order).
 *  Staging files are ignored: they grow byte by byte and are never shown. */
export function sameEntries(a: readonly Entry[], b: readonly Entry[]): boolean {
  let i = 0;
  let j = 0;
  for (;;) {
    while (i < a.length && isStaging(a[i])) i++;
    while (j < b.length && isStaging(b[j])) j++;
    if (i >= a.length || j >= b.length) return i >= a.length && j >= b.length;
    const x = a[i++];
    const y = b[j++];
    if (
      x.name !== y.name ||
      x.kind !== y.kind ||
      x.targetKind !== y.targetKind ||
      x.mode !== y.mode ||
      x.size !== y.size ||
      x.mtimeMs !== y.mtimeMs ||
      x.path !== y.path ||
      x.hidden !== y.hidden
    ) {
      return false;
    }
  }
}

export interface FocusPoint {
  cwd: string;
  focused: string | null;
  /** Row position, or -1 while the focused name is not in the listing yet. */
  index: number;
}

/** True only when the cursor or folder changed and its row exists. A focus set
 *  before the row is listed stays pending, so it scrolls when the row arrives.
 *  A row inserted above the focused one shifts its index but is not a move. */
export function focusMoved(prev: FocusPoint | null, next: FocusPoint): boolean {
  if (next.focused !== null && next.index < 0) return false;
  return prev === null || prev.cwd !== next.cwd || prev.focused !== next.focused;
}

export interface FocusStep {
  /** Keep the remembered point unchanged: the focused row is not listed yet. */
  pending: boolean;
  /** Point the next pass compares against. */
  point: FocusPoint | null;
  /** Scroll the focused row into view. */
  scroll: boolean;
}

/**
 * One pass of the list's focus effect. A focus set before its row is listed is
 * pending only while a listing is loading; once a listing completes without
 * the row, the focus retires so a later file with the same name is not treated
 * as a cursor move.
 */
export function resolveFocus(prev: FocusPoint | null, next: FocusPoint, loading: boolean): FocusStep {
  if (next.focused !== null && next.index < 0 && loading) {
    return { pending: true, point: prev, scroll: false };
  }
  return { pending: false, point: next, scroll: focusMoved(prev, next) && next.index >= 0 };
}
