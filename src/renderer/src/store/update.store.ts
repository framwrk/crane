import type { UpdateDownloadState, UpdateInfo } from "@shared/update/update.types";
import { type UpdateEvent, type UpdateUiState, initialUpdateState, reduceUpdateState } from "@/lib/update-state.utils";
import { pushToast } from "./pane.store";
import { useSyncExternalStore } from "react";

let state: UpdateUiState = initialUpdateState;
let bound = false;
let previewing = false;
let countdownTimer: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function clearCountdown(): void {
  if (countdownTimer !== null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function apply(event: UpdateEvent): UpdateUiState {
  const previous = state;
  const next = reduceUpdateState(previous, event);
  if (next !== previous) {
    state = next;
    if (previous.status === "countdown" && next.status !== "countdown") clearCountdown();
    emit();
  }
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

function downloadFailed(version: string, error: string): void {
  if (state.status !== "downloading" || state.info.version !== version) return;
  apply({ type: "download-error", version, error });
  pushToast(`Update failed: ${error}`, "error");
}

export function initUpdateEvents(): void {
  if (bound) return;
  bound = true;
  window.crane.app.onUpdateAvailable((info: UpdateInfo) => {
    if (!previewing) apply({ type: "available", info });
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
  apply({ type: "check-start" });
  try {
    const info = await window.crane.app.checkForUpdate();
    apply({ type: "check-result", info });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    apply({ type: "check-result", info: null, error: message });
    pushToast(`Couldn't check for updates: ${message}`, "error");
  }
}

export async function startDownload(): Promise<void> {
  if (previewing || state.status !== "available") return;
  const info = state.info;
  if (!info.dmgUrl) {
    await window.crane.app.openExternal(info.url);
    return;
  }
  apply({ type: "download-start" });
  try {
    await window.crane.app.downloadUpdate(info);
  } catch (err) {
    downloadFailed(info.version, err instanceof Error ? err.message : String(err));
  }
}

function beginInstall(info: UpdateInfo): void {
  clearCountdown();
  apply({ type: "begin-countdown" });
  if (state.status !== "countdown") return;
  countdownTimer = setInterval(() => {
    if (state.status !== "countdown") {
      clearCountdown();
      return;
    }
    if (state.secondsLeft === 1) {
      clearCountdown();
      apply({ type: "install-start" });
      void window.crane.app.installUpdate(info.version).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        apply({ type: "install-error", error: message });
        pushToast(`Couldn't open the installer: ${message}`, "error");
      });
      return;
    }
    apply({ type: "countdown-tick" });
  }, 1000);
}

export function cancelInstall(): void {
  if (state.status !== "countdown") return;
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
