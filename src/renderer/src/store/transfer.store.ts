import type { ConflictAction, ConflictPrompt, EndpointRef, TransferJobSnapshot } from "@shared/transfer/transfer.types";
import {
  type PaneId,
  getState,
  isModalOpen,
  isUsable,
  pushToast,
  requestAutoRefresh,
  setConflictPromptCount,
} from "./pane.store";
import { type TrackedItem, liveRefreshTargets } from "../lib/live-refresh.utils";
import { isBlockedPaneDrop, planFinderDrop } from "@/lib/drop-paths.utils";
import type { LocalDropIdentity } from "@shared/ipc/ipc-api.types";
import { TERMINAL_TRANSFER_STATES } from "@shared/transfer/transfer.constants";
import { useSyncExternalStore } from "react";

interface TransferUiState {
  jobs: TransferJobSnapshot[];
  prompts: ConflictPrompt[];
  panelExpanded: boolean;
  announcement: string;
}

let state: TransferUiState = { jobs: [], prompts: [], panelExpanded: false, announcement: "" };
const removedIds = new Set<string>();
/** Last item progress per job, so only new finishes or growth trigger a refresh. */
const jobItems = new Map<string, Map<string, TrackedItem>>();
const listeners = new Set<() => void>();

function set(patch: Partial<TransferUiState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useTransfers(): TransferUiState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

function nextAnnouncement(text: string): string {
  return state.announcement === text ? `${text}\u200b` : text;
}

/** The panel's aria-live text, exposed for tests. */
export function getTransferAnnouncement(): string {
  return state.announcement;
}

/** The current job snapshots, exposed for tests. */
export function getTransferJobs(): TransferJobSnapshot[] {
  return state.jobs;
}

/** Pending conflict prompts, exposed for tests. */
export function getConflictPrompts(): ConflictPrompt[] {
  return state.prompts;
}

/** One job update from main: panel state plus per-item live refresh. */
export function handleTransferUpdate(snapshot: TransferJobSnapshot): void {
  if (removedIds.has(snapshot.id)) return;
  const existing = state.jobs.find((j) => j.id === snapshot.id);
  const wasTerminal = existing && TERMINAL_TRANSFER_STATES.includes(existing.state);
  const jobs = existing ? state.jobs.map((j) => (j.id === snapshot.id ? snapshot : j)) : [...state.jobs, snapshot];
  const finished = !wasTerminal && TERMINAL_TRANSFER_STATES.includes(snapshot.state);
  const failed = finished && snapshot.state === "failed";
  // Compute this once for the event: a modal changes which live region owns
  // the failure for its whole lifetime. Base UI keeps both regions in the
  // accessibility tree, so writing to both would announce twice.
  const modalOpen = failed && isModalOpen();
  const failure = failed ? `Transfer failed: ${snapshot.errors[0]?.message ?? "unknown error"}` : "";
  const isTerminal = TERMINAL_TRANSFER_STATES.includes(snapshot.state);
  const prompts = isTerminal ? state.prompts.filter((p) => p.jobId !== snapshot.id) : state.prompts;
  const promptsChanged = prompts.length !== state.prompts.length;
  set({
    jobs,
    ...(promptsChanged && { prompts }),
    panelExpanded: state.panelExpanded || !existing,
    // Failures announce from one region only. A trailing zero-width space
    // alternates so a repeat still changes the live region.
    ...(finished &&
      (!failed || !modalOpen) && {
        announcement: nextAnnouncement(failed ? failure : `${snapshot.label} ${snapshot.state}`),
      }),
  });
  if (promptsChanged) setConflictPromptCount(prompts.length);
  const panes = (["left", "right"] as const).map((id) => {
    const pane = getState().panes[id];
    return { id, backend: pane.backend, cwd: pane.cwd };
  });
  const targets = liveRefreshTargets(jobItems.get(snapshot.id), snapshot, panes);
  jobItems.set(
    snapshot.id,
    new Map(snapshot.items.map((item) => [item.name, { state: item.state, doneFiles: item.doneFiles }])),
  );
  for (const id of targets.now) requestAutoRefresh(id);
  for (const id of targets.throttled) requestAutoRefresh(id, { minIntervalMs: 2000 });
  if (finished) {
    requestAutoRefresh("left");
    requestAutoRefresh("right");
    if (failed && modalOpen) {
      // The panel is covered; the toast is the only live announcement.
      pushToast(failure);
    }
  }
}

let bound = false;
export function initTransferEvents(): void {
  if (bound) return;
  bound = true;
  window.crane.transfer.onUpdate(handleTransferUpdate);
  window.crane.transfer.onConflict((prompt) => {
    set({ prompts: [...state.prompts, prompt] });
    setConflictPromptCount(state.prompts.length);
  });
  void window.crane.transfer
    .snapshots()
    .then((snapshots) => {
      const known = new Set(state.jobs.map((j) => j.id));
      const missing = snapshots.filter((s) => !known.has(s.id) && !removedIds.has(s.id));
      if (missing.length > 0) set({ jobs: [...missing, ...state.jobs] });
    })
    .catch((err) => pushToast(err instanceof Error ? err.message : String(err), "error"));
}

function setPrompts(prompts: ConflictPrompt[]): void {
  set({ prompts });
  setConflictPromptCount(prompts.length);
}

export function setPanelExpanded(expanded: boolean): void {
  set({ panelExpanded: expanded });
}

export function answerConflict(action: ConflictAction, applyToAll: boolean): void {
  const prompt = state.prompts[0];
  if (!prompt) return;
  void window.crane.transfer
    .resolveConflict(prompt.jobId, action, applyToAll)
    .catch((err) => pushToast(err instanceof Error ? err.message : String(err), "error"));
  setPrompts(applyToAll ? state.prompts.filter((p) => p.jobId !== prompt.jobId) : state.prompts.slice(1));
}

export function jobAction(id: string, action: "pause" | "resume" | "cancel" | "retry"): void {
  void window.crane.transfer[action](id).catch((err) => pushToast((err as Error).message));
}

export function itemAction(id: string, name: string, action: "pause" | "resume" | "cancel"): void {
  void window.crane.transfer[`${action}Item`](id, name).catch((err) => pushToast((err as Error).message));
}

export function removeJob(id: string): void {
  removedIds.add(id);
  jobItems.delete(id);
  void window.crane.transfer.remove(id).catch((err) => pushToast(err instanceof Error ? err.message : String(err), "error"));
  const prompts = state.prompts.filter((p) => p.jobId !== id);
  const promptsChanged = prompts.length !== state.prompts.length;
  set({ jobs: state.jobs.filter((j) => j.id !== id), ...(promptsChanged && { prompts }), announcement: "" });
  if (promptsChanged) setConflictPromptCount(prompts.length);
}

export function clearFinishedJobs(): void {
  for (const job of state.jobs.filter((j) => TERMINAL_TRANSFER_STATES.includes(j.state))) {
    removedIds.add(job.id);
    jobItems.delete(job.id);
    void window.crane.transfer
      .remove(job.id)
      .catch((err) => pushToast(err instanceof Error ? err.message : String(err), "error"));
  }
  set({ jobs: state.jobs.filter((j) => !TERMINAL_TRANSFER_STATES.includes(j.state)), announcement: "" });
}

function endpointFor(id: PaneId): EndpointRef {
  const backend = getState().panes[id].backend;
  return backend.kind === "sftp" ? { kind: "sftp", sessionId: backend.sessionId } : { kind: "local" };
}

/** Queue a copy of the given names from one pane's cwd into a destination dir. */
export async function enqueuePaneCopy(
  fromPane: PaneId,
  toPane: PaneId,
  names: string[],
  destDirOverride?: string,
): Promise<void> {
  const panes = getState().panes;
  if (names.length === 0) return;
  if (panes[toPane].view === "terminal") return;
  if (panes[fromPane].backend.kind === "none" || panes[toPane].backend.kind === "none") {
    pushToast("Connect to a server first", "info");
    return;
  }
  const from = endpointFor(fromPane);
  const to = endpointFor(toPane);
  const sourceBase = panes[fromPane].cwd;
  const destDir = destDirOverride ?? panes[toPane].cwd;
  if (isBlockedPaneDrop({ from, to, sourceBase, names, destDir })) return;
  try {
    await window.crane.transfer.enqueue({
      from,
      to,
      sourceBase,
      names,
      destDir,
    });
    set({ panelExpanded: true });
  } catch (err) {
    pushToast((err as Error).message);
  }
}

/** Queue Finder-dropped absolute paths into a pane's folder. */
export async function enqueueLocalPaths(toPane: PaneId, paths: string[], destDirOverride?: string): Promise<void> {
  const pane = getState().panes[toPane];
  if (paths.length === 0 || !isUsable(pane)) return;
  const destDir = destDirOverride ?? pane.cwd;
  const to = endpointFor(toPane);
  const destIsLocal = pane.backend.kind === "local";

  let sameFolder: string[] = [];
  let containers: string[] = [];
  if (destIsLocal) {
    let identity: LocalDropIdentity;
    try {
      identity = await window.crane.transfer.localDropIdentity(paths, destDir);
    } catch {
      pushToast("Couldn't read the destination folder");
      return;
    }
    if (!identity.resolved) {
      pushToast("Couldn't read the destination folder");
      return;
    }
    sameFolder = identity.sameFolder;
    containers = identity.containers;
  }

  const ignored = new Set(sameFolder);
  const refused = new Set(containers);
  const candidates = paths.filter((path) => !ignored.has(path) && !refused.has(path));
  const plan = planFinderDrop(candidates, destDir, destIsLocal);
  const skippedSelf = [...new Set([...plan.skippedSelf, ...containers])];
  if (skippedSelf.length > 0) pushToast("Can't copy a folder into itself");
  if (plan.groups.length === 0) {
    if (paths.length > 0 && skippedSelf.length === 0 && plan.skippedSameFolder.length === 0 && sameFolder.length === 0) {
      pushToast("Only files and folders from Finder can be dropped here", "info");
    }
    return;
  }
  try {
    for (const group of plan.groups) {
      await window.crane.transfer.enqueue({
        from: { kind: "local" },
        to,
        sourceBase: group.sourceBase,
        names: group.names,
        destDir,
      });
    }
    set({ panelExpanded: true });
  } catch (err) {
    pushToast((err as Error).message);
  }
}
