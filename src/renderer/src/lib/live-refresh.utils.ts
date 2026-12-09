/** Pure helpers behind live refresh: which panes a transfer update touches,
 *  and whether two listings are identical enough to skip a re-render. */
import type { EndpointRef, TransferItemState, TransferJobSnapshot } from "@shared/transfer/transfer.types";
import type { PaneBackend, PaneId } from "../store/pane.store";
import type { Entry } from "@shared/fs/fs.types";
import { isDirLike } from "./entry.utils";

export interface PaneTarget {
  id: PaneId;
  backend: PaneBackend;
  cwd: string;
}

const ITEM_TERMINAL_STATES: readonly TransferItemState[] = ["completed", "skipped", "failed", "canceled"];

export function endpointMatches(to: EndpointRef, backend: PaneBackend): boolean {
  if (to.kind === "local") return backend.kind === "local";
  return backend.kind === "sftp" && backend.sessionId === to.sessionId;
}

function isInside(cwd: string, dir: string): boolean {
  if (cwd === dir) return true;
  return cwd.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

function joinPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir.replace(/\/$/, "")}/${name}`;
}

/**
 * `now`: panes showing the destination folder where an item reached a
 * terminal state since the previous snapshot.
 * `throttled`: panes inside a folder that is still being copied, bounded by
 * the pane's own 2 s interval.
 */
export function liveRefreshTargets(
  prev: ReadonlyMap<string, TransferItemState> | undefined,
  next: TransferJobSnapshot,
  panes: readonly PaneTarget[],
): { now: PaneId[]; throttled: PaneId[] } {
  const now: PaneId[] = [];
  const throttled: PaneId[] = [];
  if (prev) {
    for (const item of next.items) {
      const was = prev.get(item.name);
      if (!was || ITEM_TERMINAL_STATES.includes(was)) continue;
      if (!ITEM_TERMINAL_STATES.includes(item.state)) continue;
      for (const pane of panes) {
        if (now.includes(pane.id)) continue;
        if (endpointMatches(next.to, pane.backend) && pane.cwd === next.destDir) now.push(pane.id);
      }
    }
  }

  for (const item of next.items) {
    if (item.state !== "running" || item.doneFiles === 0) continue;
    const was = prev?.get(item.name);
    if (was === undefined) continue; // First snapshot: no growth to observe yet.
    const dir = joinPath(next.destDir, item.name);
    for (const pane of panes) {
      if (throttled.includes(pane.id)) continue;
      if (endpointMatches(next.to, pane.backend) && isInside(pane.cwd, dir)) throttled.push(pane.id);
    }
  }
  return { now, throttled };
}

/** True when two listings show the same rows (name, isDir, size, mtimeMs, in order). */
export function sameEntries(a: readonly Entry[], b: readonly Entry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x.name !== y.name || isDirLike(x) !== isDirLike(y) || x.size !== y.size || x.mtimeMs !== y.mtimeMs) return false;
  }
  return true;
}
