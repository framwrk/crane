import type { UpdateDownloadState, UpdateInfo } from "@shared/update/update.types";
import { compareVersions } from "@shared/version/version.utils";

export const COUNTDOWN_SECONDS = 5;
export const MIN_CHECK_SPIN_MS = 2000;
export const SPIN_TURN_MS = 1000;

export type UpdateUiState =
  | { status: "idle"; result: "unknown" | "current" | "failed"; error?: string }
  | { status: "checking"; startedAt: number }
  | { status: "available"; info: UpdateInfo; error?: string }
  | { status: "downloading"; info: UpdateInfo; received: number; total: number }
  | { status: "ready"; info: UpdateInfo; error?: string }
  | { status: "countdown"; info: UpdateInfo; secondsLeft: 5 | 4 | 3 | 2 | 1 }
  | { status: "installing"; info: UpdateInfo };

export type UpdateEvent =
  | { type: "check-start"; at: number }
  | { type: "check-result"; info: UpdateInfo | null; error?: string }
  | { type: "available"; info: UpdateInfo }
  | { type: "download-start" }
  | { type: "download-progress"; state: UpdateDownloadState }
  | { type: "download-error"; version: string; error: string }
  | { type: "begin-countdown" }
  | { type: "countdown-tick" }
  | { type: "cancel-countdown" }
  | { type: "install-start" }
  | { type: "install-error"; error: string; downloadRequired?: boolean }
  | { type: "reset" };

export const initialUpdateState: UpdateUiState = { status: "idle", result: "unknown" };

function isSameVersion(info: UpdateInfo, version: string): boolean {
  return info.version === version;
}

/** Transition the single update state. Pure so every branch is unit-tested. */
export function reduceUpdateState(state: UpdateUiState, event: UpdateEvent): UpdateUiState {
  switch (event.type) {
    case "reset":
      return initialUpdateState;
    case "check-start":
      return state.status === "idle" ? { status: "checking", startedAt: event.at } : state;
    case "check-result":
      if (state.status !== "checking") return state;
      if (event.info) return { status: "available", info: event.info };
      return event.error ? { status: "idle", result: "failed", error: event.error } : { status: "idle", result: "current" };
    case "available":
      if (state.status === "idle" || state.status === "checking") return { status: "available", info: event.info };
      if (state.status === "available") {
        return compareVersions(event.info.version, state.info.version) > 0 ? { status: "available", info: event.info } : state;
      }
      return state;
    case "download-start":
      return state.status === "available" && state.info.downloadUrl
        ? { status: "downloading", info: state.info, received: 0, total: 0 }
        : state;
    case "download-progress": {
      const eventState = event.state;
      if (state.status !== "downloading" || !isSameVersion(state.info, eventState.version)) return state;
      if (eventState.status === "downloading") {
        return {
          status: "downloading",
          info: state.info,
          received: Math.max(0, eventState.receivedBytes),
          total: Math.max(0, eventState.totalBytes),
        };
      }
      if (eventState.status === "done") return { status: "ready", info: state.info };
      if (eventState.status === "error") {
        return { status: "available", info: state.info, error: eventState.error ?? "Download failed" };
      }
      return state;
    }
    case "download-error":
      if (state.status !== "downloading" || !isSameVersion(state.info, event.version)) return state;
      return { status: "available", info: state.info, error: event.error };
    case "begin-countdown":
      return state.status === "ready" ? { status: "countdown", info: state.info, secondsLeft: COUNTDOWN_SECONDS } : state;
    case "countdown-tick":
      if (state.status !== "countdown") return state;
      return state.secondsLeft > 1
        ? { status: "countdown", info: state.info, secondsLeft: (state.secondsLeft - 1) as 4 | 3 | 2 | 1 }
        : { status: "installing", info: state.info };
    case "cancel-countdown":
      return state.status === "countdown" ? { status: "ready", info: state.info } : state;
    case "install-start":
      return state.status === "countdown" ? { status: "installing", info: state.info } : state;
    case "install-error":
      if (state.status !== "installing") return state;
      return event.downloadRequired
        ? { status: "available", info: state.info, error: event.error }
        : { status: "ready", info: state.info, error: event.error };
  }
}

export type UpdateIcon = "refresh" | "download" | "apply";
export type UpdateTone = "muted" | "active" | "downloading" | "ready" | "disabled" | "countdown" | "installing";

export interface UpdateButtonView {
  icon: UpdateIcon;
  tone: UpdateTone;
  label: string;
  ariaDisabled: boolean;
  spinning: boolean;
  ring: { progress: number | null } | null;
  countdownText: string | null;
}

/** Version text shared by the footer and Settings, including the beta suffix. */
export function versionLabel(info: Pick<UpdateInfo, "version" | "prerelease">): string {
  return `${info.version}${info.prerelease ? " (beta)" : ""}`;
}

/**
 * What applying the update does, for the texts about it. An AppImage replaces
 * itself and opens again; every other file is an installer.
 */
export function updateApplyText(
  info: Pick<UpdateInfo, "downloadUrl">,
  activeTransfers = false,
): { action: string; failed: string; busy: string } {
  if (info.downloadUrl?.endsWith(".AppImage")) {
    return {
      action: activeTransfers ? "cancel active transfers and restart Crane" : "restart Crane",
      failed: "Couldn't install the update",
      busy: "Restarting Crane…",
    };
  }
  return {
    action: `${activeTransfers ? "cancel active transfers, " : ""}close Crane and open the installer`,
    failed: "Couldn't open the installer",
    busy: "Opening the installer…",
  };
}

/**
 * Live-region text for a status transition, or null to keep the previous
 * text. A starting check clears the region so a repeated identical result is
 * announced again; a failed check is left to the toast's own role=status.
 */
export function updateAnnouncement(previous: UpdateUiState["status"], next: UpdateUiState): string | null {
  if (next.status === "countdown" && previous !== "countdown") {
    return `Closing Crane in ${COUNTDOWN_SECONDS} seconds to update. Press the Update button to cancel.`;
  }
  if (previous === "countdown" && next.status === "ready") return "Update cancelled.";
  if (next.status === "checking") return "";
  if (previous === "checking" && next.status === "idle") {
    return next.result === "failed" ? "" : "Crane is up to date.";
  }
  if (previous === "checking" && next.status === "available") {
    return `Crane ${versionLabel(next.info)} is available.`;
  }
  return null;
}

/**
 * Remaining delay before a non-update check result may be shown: at least
 * MIN_CHECK_SPIN_MS, rounded up to a whole icon turn so the spin never snaps
 * back from a half turn.
 */
export function checkHoldMs(startedAt: number, now: number): number {
  const elapsed = now - startedAt;
  const target = Math.max(MIN_CHECK_SPIN_MS, Math.ceil(elapsed / SPIN_TURN_MS) * SPIN_TURN_MS);
  return Math.max(0, target - elapsed);
}

function progressText(received: number, total: number): string {
  if (total <= 0) return "";
  const percent = Math.min(100, Math.max(0, Math.round((received / total) * 100)));
  return ` — ${percent}%`;
}

/** Presentation for the footer; the label is both the tooltip and aria-label. */
export function updateButtonView(state: UpdateUiState, context: { activeTransfers: boolean }): UpdateButtonView {
  switch (state.status) {
    case "idle":
      return {
        icon: "refresh",
        tone: "muted",
        label:
          state.result === "current"
            ? "Crane is up to date. Click to check again."
            : state.result === "failed"
              ? "Couldn't reach GitHub Releases. Click to try again."
              : "Check for updates",
        ariaDisabled: false,
        spinning: false,
        ring: null,
        countdownText: null,
      };
    case "checking":
      return {
        icon: "refresh",
        tone: "disabled",
        label: "Checking for updates…",
        ariaDisabled: true,
        spinning: true,
        ring: null,
        countdownText: null,
      };
    case "available":
      return {
        icon: "download",
        tone: "active",
        label: state.error
          ? `Update failed: ${state.error}. Click to try again.`
          : state.info.downloadUrl
            ? `Crane ${versionLabel(state.info)} is available. Click to download.`
            : `Crane ${versionLabel(state.info)} is available. Click to open the release page.`,
        ariaDisabled: false,
        spinning: false,
        ring: null,
        countdownText: null,
      };
    case "downloading":
      return {
        icon: "download",
        tone: "downloading",
        label: `Downloading Crane ${versionLabel(state.info)}${progressText(state.received, state.total)}`,
        ariaDisabled: true,
        spinning: false,
        ring: { progress: state.total > 0 ? state.received / state.total : null },
        countdownText: null,
      };
    case "ready":
      return {
        icon: "apply",
        tone: "ready",
        label: state.error
          ? `${updateApplyText(state.info).failed}: ${state.error}. Click to try again.`
          : `Crane ${versionLabel(state.info)} is ready. Click to ${updateApplyText(state.info, context.activeTransfers).action}.`,
        ariaDisabled: false,
        spinning: false,
        ring: null,
        countdownText: null,
      };
    case "countdown":
      return {
        icon: "apply",
        tone: "countdown",
        label: `Closing Crane in ${state.secondsLeft}s to update. Click to cancel.`,
        ariaDisabled: false,
        spinning: false,
        ring: { progress: null },
        countdownText: `${state.secondsLeft}s`,
      };
    case "installing":
      return {
        icon: "apply",
        tone: "installing",
        label: updateApplyText(state.info).busy,
        ariaDisabled: true,
        spinning: false,
        ring: null,
        countdownText: null,
      };
  }
}

/** SVG dash offset for a fraction; null/non-finite is an empty arc. */
export function ringDashOffset(progress: number | null, radius: number): number {
  const circumference = 2 * Math.PI * radius;
  if (progress === null || !Number.isFinite(progress)) return circumference;
  const clamped = Math.min(1, Math.max(0, progress));
  return circumference * (1 - clamped);
}
