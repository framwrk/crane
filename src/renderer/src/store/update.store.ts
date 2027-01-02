import { UPDATE_ERROR_CODES, type UpdateDownloadState, type UpdateInfo } from "@shared/update/update.types";
import {
  type UpdateEvent,
  type UpdateUiState,
  checkHoldMs,
  initialUpdateState,
  reduceUpdateState,
  updateApplyText,
} from "@/lib/update-state.utils";
import { pushToast } from "./pane.store";
import { useSyncExternalStore } from "react";

let state: UpdateUiState = initialUpdateState;
let bound = false;
let previewing = false;
let countdownTimer: ReturnType<typeof setInterval> | null = null;
let countdownStartedAt = 0;
let checkToken = 0;
let checkHoldTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const CANCEL_GRACE_MS = 300;

function emit(): void {
  for (const listener of listeners) listener();
}

function clearCountdown(): void {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function clearCheckHold(): void {
  if (checkHoldTimer !== null) {
    clearTimeout(checkHoldTimer);
    checkHoldTimer = null;
  }
}

function apply(event: UpdateEvent): UpdateUiState {
  const previous = state;
  const next = reduceUpdateState(previous, event);
  if (next !== previous) {
    state = next;
    if (previous.status === "countdown" && next.status !== "countdown") {
      clearCountdown();
      countdownStartedAt = 0;
    }
    emit();
  }
  return state;
}

/** Current state for non-React callers and tests. */
export function getUpdateState(): UpdateUiState {
  return state;
}

export function useUpdateState(): UpdateUiState {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => state,
  );
}

function downloadFailed(version: string, error: string, code?: string): void {
  if (state.status !== "downloading" || state.info.version !== version) return;
  apply({ type: "download-error", version, error });
  const prefix = code === UPDATE_ERROR_CODES.busy ? "Couldn't start the download" : "Update failed";
  pushToast(`${prefix}: ${error}`, "error");
}

function installFailed(error: string, code?: string): void {
  const downloadRequired = code === UPDATE_ERROR_CODES.downloadRequired;
  const failed = state.status === "installing" && !downloadRequired ? updateApplyText(state.info).failed : "Update failed";
  apply({ type: "install-error", error, downloadRequired });
  pushToast(`${failed}: ${error}`, "error");
}

export function initUpdateEvents(): void {
  if (bound) return;
  bound = true;
  window.crane.app.onUpdateAvailable((info: UpdateInfo) => {
    if (previewing) return;
    // The auto result owns the button now; a pending manual hold would only
    // surface its overdue failure over the fresh update.
    clearCheckHold();
    apply({ type: "available", info });
  });
  window.crane.app.onUpdateDownloadState((download: UpdateDownloadState) => {
    if (previewing) return;
    if (download.status === "error") {
      const wasDownloading = state.status === "downloading" && state.info.version === download.version;
      apply({ type: "download-progress", state: download });
      if (wasDownloading) pushToast(`Update failed: ${download.error ?? "Download failed"}`, "error");
      return;
    }
    apply({ type: "download-progress", state: download });
  });
}

export async function checkForUpdates(): Promise<void> {
  if (previewing || state.status !== "idle") return;
  const token = ++checkToken;
  const startedAt = Date.now();
  apply({ type: "check-start", at: startedAt });
  let info: UpdateInfo | null = null;
  let error: string | undefined;
  try {
    info = await window.crane.app.checkForUpdate();
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  // Superseded by a later click or preview, or an auto check already moved
  // the state on: drop this result entirely.
  if (token !== checkToken || getUpdateState().status !== "checking") return;
  // An update found stops the spin at once; otherwise hold the checking look
  // for at least two whole-turn seconds before showing the outcome.
  if (info) {
    apply({ type: "check-result", info });
    return;
  }
  checkHoldTimer = setTimeout(
    () => {
      checkHoldTimer = null;
      // Only a still-running check may land its result; anything that moved
      // the state on (an auto update, a preview) already owns the outcome.
      if (token !== checkToken || getUpdateState().status !== "checking") return;
      apply({ type: "check-result", info: null, error });
      if (error) pushToast(`Couldn't check for updates: ${error}`, "error");
    },
    checkHoldMs(startedAt, Date.now()),
  );
}

export async function startDownload(): Promise<void> {
  if (previewing || state.status !== "available") return;
  const info = state.info;
  if (!info.downloadUrl) {
    try {
      await window.crane.app.openExternal(info.url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      pushToast(`Couldn't open the release page: ${message}`, "error");
    }
    return;
  }
  apply({ type: "download-start" });
  try {
    const result = await window.crane.app.downloadUpdate(info);
    if (!result.ok) downloadFailed(info.version, result.error.message, result.error.code);
  } catch (err) {
    downloadFailed(info.version, err instanceof Error ? err.message : String(err));
  }
}

function beginInstall(info: UpdateInfo): void {
  clearCountdown();
  apply({ type: "begin-countdown" });
  if (state.status !== "countdown") return;
  countdownStartedAt = Date.now();
  countdownTimer = setInterval(() => {
    if (state.status !== "countdown") {
      clearCountdown();
      return;
    }
    if (state.secondsLeft === 1) {
      clearCountdown();
      apply({ type: "install-start" });
      void window.crane.app.installUpdate(info.version).then(
        (result) => {
          if (!result.ok) installFailed(result.error.message, result.error.code);
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          installFailed(message, (err as { code?: unknown } | null)?.code as string | undefined);
        },
      );
      return;
    }
    apply({ type: "countdown-tick" });
  }, 1000);
}

export function cancelInstall(): void {
  if (state.status !== "countdown") return;
  // A double-click on Ready starts and immediately cancels; ignore that.
  if (Date.now() - countdownStartedAt < CANCEL_GRACE_MS) return;
  apply({ type: "cancel-countdown" });
}

export function activateUpdateButton(): void {
  switch (state.status) {
    case "idle":
      void checkForUpdates();
      return;
    case "available":
      void startDownload();
      return;
    case "ready":
      beginInstall(state.info);
      return;
    case "countdown":
      cancelInstall();
      return;
    case "checking":
    case "downloading":
    case "installing":
      return;
  }
}

/**
 * Dev-only state forcing for screenshots. Freezes real events until called
 * with null. This is guarded by import.meta.env.DEV and tree-shaken.
 */
export function previewUpdateState(next: UpdateUiState | null): void {
  previewing = next !== null;
  checkToken += 1;
  clearCheckHold();
  clearCountdown();
  state = next ?? initialUpdateState;
  emit();
}

if (import.meta.env.DEV) {
  (
    window as typeof window & {
      __cranePreviewUpdate?: (next: UpdateUiState | null) => void;
    }
  ).__cranePreviewUpdate = previewUpdateState;
}
