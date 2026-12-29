import type {
  InterruptedTransfer,
  RecoveryCleanupResult,
  RecoveryDecision,
  RecoveryProblem,
  RecoveryReviewSummary,
  RecoverySecrets,
  RecoverySide,
} from "@shared/transfer/transfer-recovery.types";
import { defineDialog } from "./modal.store";
import { pushToast } from "./pane.store";
import { useSyncExternalStore } from "react";

/**
 * What the recovery dialog shows.
 * - checking: reconnecting and checking the saved file list; recorded progress is unverified.
 * - secret: a side needs a one-time password or passphrase before the action can retry.
 * - ready: the check finished; the summary is verified.
 * - failed: the action stopped; the message says why.
 * - resuming: Resume was confirmed and is being queued.
 */
export type RecoveryDialogPhase =
  | { kind: "checking" }
  | { kind: "secret"; problem: Extract<RecoveryProblem, { code: "needsSecret" }> }
  | { kind: "ready"; summary: RecoveryReviewSummary }
  | { kind: "failed"; problem: RecoveryProblem }
  | { kind: "resuming"; summary: RecoveryReviewSummary };

export interface RecoveryDialogState {
  jobId: string;
  /** review: Review → Resume. cleanup: Discard or Retry needing a secret. */
  purpose: "review" | "cleanup";
  phase: RecoveryDialogPhase;
  decisions: Record<string, RecoveryDecision>;
}

interface RecoveryUiState {
  interrupted: InterruptedTransfer[];
  /** Jobs with a Discard, Retry or Forget in flight. */
  busy: Record<string, true>;
  /** Why a job's cleanup is still pending, from this run's last attempt. */
  notes: Record<string, string>;
  dialog: RecoveryDialogState | null;
}

let state: RecoveryUiState = { interrupted: [], busy: {}, notes: {}, dialog: null };
/**
 * One-time secrets typed into the dialog. Held only while the dialog is open,
 * never in the published state, and dropped when it closes.
 */
let secrets: RecoverySecrets = {};
/** Ignores answers for a dialog that was closed or replaced meanwhile. */
let dialogToken = 0;
const listeners = new Set<() => void>();

function set(patch: Partial<RecoveryUiState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTransferRecovery(): RecoveryUiState {
  return useSyncExternalStore(subscribe, () => state);
}

/** The interrupted-transfer review or cleanup dialog. */
export const recoveryDialog = defineDialog(subscribe, () => state.dialog !== null);

/** The current state, exposed for tests. */
export function getTransferRecoveryState(): RecoveryUiState {
  return state;
}

/** Test hook: start from an empty state. */
export function resetTransferRecoveryForTests(): void {
  secrets = {};
  dialogToken++;
  set({ interrupted: [], busy: {}, notes: {}, dialog: null });
}

/** Read the saved jobs. Read-only: this never connects or touches a file. */
export async function loadInterruptedTransfers(): Promise<void> {
  try {
    set({ interrupted: await window.crane.transferRecovery.list() });
  } catch (err) {
    pushToast((err as Error).message);
  }
}

function sideLabel(side: RecoverySide): string {
  return side === "source" ? "source" : "destination";
}

/** One line of app-owned text for a recovery problem. */
export function recoveryProblemText(problem: RecoveryProblem): string {
  switch (problem.code) {
    case "needsSecret":
      return problem.rejected
        ? `The ${sideLabel(problem.side)} server refused that ${problem.kind}.`
        : `Enter the ${problem.kind} for ${problem.username}@${problem.host} to continue.`;
    case "connectFailed":
    case "unavailable":
    case "timedOut":
      return problem.message;
  }
}

function openDialog(dialog: RecoveryDialogState): number {
  dialogToken++;
  set({ dialog });
  return dialogToken;
}

function updateDialog(token: number, patch: Partial<RecoveryDialogState>): void {
  if (token !== dialogToken || !state.dialog) return;
  set({ dialog: { ...state.dialog, ...patch } });
}

async function runReview(jobId: string, token: number): Promise<void> {
  try {
    const result = await window.crane.transferRecovery.review(jobId, secrets);
    if (token !== dialogToken) return;
    if (result.ok) {
      const decisions: Record<string, RecoveryDecision> = {};
      updateDialog(token, { phase: { kind: "ready", summary: result.review }, decisions });
    } else if (result.problem.code === "needsSecret") {
      // A refused secret must not be retried silently.
      delete secrets[result.problem.side];
      updateDialog(token, { phase: { kind: "secret", problem: result.problem } });
    } else {
      updateDialog(token, { phase: { kind: "failed", problem: result.problem } });
    }
  } catch (err) {
    updateDialog(token, { phase: { kind: "failed", problem: { code: "unavailable", message: (err as Error).message } } });
  }
}

/**
 * Review a saved job: reconnect through the usual sign-in and host-key or
 * certificate prompts, then check the saved file list. Nothing is written.
 */
export function reviewInterrupted(jobId: string): void {
  secrets = {};
  const token = openDialog({ jobId, purpose: "review", phase: { kind: "checking" }, decisions: {} });
  void runReview(jobId, token);
}

/** Choose what happens to one conflicting file. */
export function setRecoveryDecision(relPath: string, decision: RecoveryDecision): void {
  const dialog = state.dialog;
  if (!dialog || dialog.phase.kind !== "ready") return;
  set({ dialog: { ...dialog, decisions: { ...dialog.decisions, [relPath]: decision } } });
}

/** True once every conflict in the summary has a decision. */
export function recoveryDecisionsComplete(
  summary: RecoveryReviewSummary,
  decisions: Record<string, RecoveryDecision>,
): boolean {
  return summary.files.every((file) => file.status !== "decide" || decisions[file.relPath] !== undefined);
}

/** Resume after the user confirmed the reviewed summary. */
export async function resumeReviewed(): Promise<void> {
  const dialog = state.dialog;
  if (!dialog || dialog.phase.kind !== "ready") return;
  const { summary } = dialog.phase;
  if (!recoveryDecisionsComplete(summary, dialog.decisions)) return;
  const token = dialogToken;
  updateDialog(token, { phase: { kind: "resuming", summary } });
  try {
    const result = await window.crane.transferRecovery.resume(dialog.jobId, dialog.decisions);
    if (result.ok) set({ interrupted: state.interrupted.filter((job) => job.id !== dialog.jobId) });
    if (token !== dialogToken) return;
    if (!result.ok) {
      updateDialog(token, { phase: { kind: "failed", problem: { code: "unavailable", message: result.message } } });
      return;
    }
    secrets = {};
    dialogToken++;
    set({ dialog: null });
  } catch (err) {
    updateDialog(token, { phase: { kind: "failed", problem: { code: "unavailable", message: (err as Error).message } } });
  }
}

function applyCleanup(jobId: string, result: RecoveryCleanupResult, token: number | null): void {
  const busy = { ...state.busy };
  delete busy[jobId];
  const notes = { ...state.notes };
  delete notes[jobId];
  if (result.status === "removed") {
    const closeDialog = state.dialog?.jobId === jobId;
    if (closeDialog) {
      secrets = {};
      dialogToken++;
    }
    set({
      busy,
      notes,
      interrupted: state.interrupted.filter((job) => job.id !== jobId),
      ...(closeDialog ? { dialog: null } : {}),
    });
    return;
  }
  const problem = result.problem;
  const interrupted = state.interrupted.map((job) =>
    job.id === jobId && job.status !== "unreadable" ? { ...job, state: "cleanupPending" as const } : job,
  );
  if (problem.code === "needsSecret") {
    delete secrets[problem.side];
    set({ busy, notes, interrupted });
    const phase: RecoveryDialogPhase = { kind: "secret", problem };
    if (token !== null && token === dialogToken) updateDialog(token, { phase });
    else openDialog({ jobId, purpose: "cleanup", phase, decisions: {} });
    return;
  }
  notes[jobId] = recoveryProblemText(problem);
  set({ busy, notes, interrupted });
  if (token !== null && token === dialogToken && state.dialog?.jobId === jobId) {
    secrets = {};
    dialogToken++;
    set({ dialog: null });
  }
}

async function runCleanup(jobId: string, action: "discard" | "retryCleanup", token: number | null): Promise<void> {
  set({ busy: { ...state.busy, [jobId]: true } });
  try {
    const result = await window.crane.transferRecovery[action](jobId, secrets);
    applyCleanup(jobId, result, token);
  } catch (err) {
    applyCleanup(jobId, { status: "cleanupPending", problem: { code: "unavailable", message: (err as Error).message } }, token);
  }
}

/** Discard a saved job, removing only the partial files it recorded. */
export function discardInterrupted(jobId: string): Promise<void> {
  secrets = {};
  return runCleanup(jobId, "discard", null);
}

/** Try the pending cleanup of a discarded job again. */
export function retryInterruptedCleanup(jobId: string): Promise<void> {
  secrets = {};
  return runCleanup(jobId, "retryCleanup", null);
}

/** Drop the record and leave any partial files where they are. */
export async function forgetInterrupted(jobId: string): Promise<void> {
  set({ busy: { ...state.busy, [jobId]: true } });
  try {
    await window.crane.transferRecovery.forget(jobId);
    applyCleanup(jobId, { status: "removed" }, null);
  } catch (err) {
    const busy = { ...state.busy };
    delete busy[jobId];
    set({ busy });
    pushToast((err as Error).message);
  }
}

/** Submit the one-time secret the dialog asked for, then retry its action. */
export function submitRecoverySecret(secret: string): void {
  const dialog = state.dialog;
  if (!dialog || dialog.phase.kind !== "secret") return;
  secrets = { ...secrets, [dialog.phase.problem.side]: secret };
  const token = dialogToken;
  if (dialog.purpose === "review") {
    updateDialog(token, { phase: { kind: "checking" } });
    void runReview(dialog.jobId, token);
  } else {
    void runCleanup(dialog.jobId, "retryCleanup", token);
  }
}

/** Close the dialog. A review in progress is stopped and its sessions closed. */
export function closeRecoveryDialog(): void {
  const dialog = state.dialog;
  if (!dialog) return;
  secrets = {};
  dialogToken++;
  set({ dialog: null });
  if (dialog.purpose === "review" && dialog.phase.kind !== "resuming") {
    void window.crane.transferRecovery.cancelReview(dialog.jobId).catch(() => {});
  }
}
