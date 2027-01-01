import {
  COUNTDOWN_SECONDS,
  type UpdateUiState,
  checkHoldMs,
  initialUpdateState,
  reduceUpdateState,
  ringDashOffset,
  updateAnnouncement,
  updateButtonView,
} from "../src/renderer/src/lib/update-state.utils";
import { describe, expect, test } from "bun:test";
import type { UpdateInfo } from "../src/shared/update/update.types";

const info = (version = "0.12.0"): UpdateInfo => ({
  version,
  url: `https://github.com/framwrk/crane/releases/tag/v${version}`,
  prerelease: false,
  downloadUrl: `https://github.com/framwrk/crane/releases/download/v${version}/crane-${version}.dmg`,
  notes: null,
});

const idle = (result: "unknown" | "current" | "failed" = "unknown", error?: string): UpdateUiState => ({
  status: "idle",
  result,
  ...(error ? { error } : {}),
});

describe("reduceUpdateState", () => {
  test("checks only from idle and records current, available or failed", () => {
    const checking = reduceUpdateState(initialUpdateState, { type: "check-start", at: 1000 });
    expect(checking).toEqual({ status: "checking", startedAt: 1000 });
    expect(reduceUpdateState(checking, { type: "check-result", info: null })).toEqual({
      status: "idle",
      result: "current",
    });
    expect(reduceUpdateState(checking, { type: "check-result", info: null, error: "offline" })).toEqual({
      status: "idle",
      result: "failed",
      error: "offline",
    });
    expect(reduceUpdateState(checking, { type: "check-result", info: info() })).toEqual({
      status: "available",
      info: info(),
    });
    expect(reduceUpdateState({ status: "available", info: info() }, { type: "check-start", at: 0 })).toEqual({
      status: "available",
      info: info(),
    });
  });

  test("auto-available only affects idle or a newer available version", () => {
    expect(reduceUpdateState(idle(), { type: "available", info: info() })).toEqual({
      status: "available",
      info: info(),
    });
    expect(
      reduceUpdateState({ status: "available", info: info("0.12.0") }, { type: "available", info: info("0.13.0") }),
    ).toEqual({
      status: "available",
      info: info("0.13.0"),
    });
    expect(
      reduceUpdateState({ status: "available", info: info("0.13.0") }, { type: "available", info: info("0.12.0") }),
    ).toEqual({
      status: "available",
      info: info("0.13.0"),
    });
    for (const state of [
      { status: "downloading" as const, info: info(), received: 1, total: 2 },
      { status: "ready" as const, info: info() },
      { status: "countdown" as const, info: info(), secondsLeft: 3 as const },
      { status: "installing" as const, info: info() },
    ]) {
      expect(reduceUpdateState(state, { type: "available", info: info("9.9.9") })).toBe(state);
    }
  });

  test("check-start records the spin start only from each idle result", () => {
    for (const result of ["unknown", "current", "failed"] as const) {
      const state = reduceUpdateState(idle(result), { type: "check-start", at: 5000 });
      expect(state).toEqual({ status: "checking", startedAt: 5000 });
    }
    for (const state of [
      { status: "available" as const, info: info() },
      { status: "downloading" as const, info: info(), received: 1, total: 2 },
      { status: "ready" as const, info: info() },
    ]) {
      expect(reduceUpdateState(state, { type: "check-start", at: 5000 })).toBe(state);
    }
  });

  test("an auto check result arriving during the spin switches to available at once", () => {
    const checking = reduceUpdateState(idle(), { type: "check-start", at: 0 });
    const available = reduceUpdateState(checking, { type: "available", info: info("0.13.0") });
    expect(available).toEqual({ status: "available", info: info("0.13.0") });
    expect(reduceUpdateState(available, { type: "check-result", info: null })).toBe(available);
    expect(reduceUpdateState(available, { type: "check-result", info: info() })).toBe(available);
  });

  test("checkHoldMs holds at least two seconds and never snaps back from a half turn", () => {
    expect(checkHoldMs(0, 100)).toBe(1900);
    expect(checkHoldMs(0, 2000)).toBe(0);
    expect(checkHoldMs(0, 2300)).toBe(700);
    expect(checkHoldMs(0, 2999)).toBe(1);
    expect(checkHoldMs(0, 3000)).toBe(0);
  });

  test("download progress, completion and failure stay on the same version", () => {
    const available: UpdateUiState = { status: "available", info: info() };
    const downloading = reduceUpdateState(available, { type: "download-start" });
    expect(downloading).toEqual({ status: "downloading", info: info(), received: 0, total: 0 });
    expect(reduceUpdateState(downloading, { type: "download-start" })).toBe(downloading);

    const progress = reduceUpdateState(downloading, {
      type: "download-progress",
      state: { status: "downloading", version: "0.12.0", receivedBytes: 42, totalBytes: 100 },
    });
    expect(progress).toEqual({ status: "downloading", info: info(), received: 42, total: 100 });
    expect(
      reduceUpdateState(progress, {
        type: "download-progress",
        state: { status: "downloading", version: "0.13.0", receivedBytes: 90, totalBytes: 100 },
      }),
    ).toBe(progress);
    expect(
      reduceUpdateState(progress, {
        type: "download-progress",
        state: { status: "done", version: "0.12.0", receivedBytes: 100, totalBytes: 100 },
      }),
    ).toEqual({
      status: "ready",
      info: info(),
    });
    expect(
      reduceUpdateState(progress, {
        type: "download-progress",
        state: { status: "error", version: "0.12.0", receivedBytes: 40, totalBytes: 100, error: "network" },
      }),
    ).toEqual({ status: "available", info: info(), error: "network" });
  });

  test("countdown walks five seconds to installing, and cancel returns to ready", () => {
    let state: UpdateUiState = { status: "ready", info: info() };
    state = reduceUpdateState(state, { type: "begin-countdown" });
    expect(state).toEqual({ status: "countdown", info: info(), secondsLeft: COUNTDOWN_SECONDS });
    for (const seconds of [4, 3, 2, 1] as const) {
      state = reduceUpdateState(state, { type: "countdown-tick" });
      expect(state).toEqual({ status: "countdown", info: info(), secondsLeft: seconds });
    }
    expect(reduceUpdateState(state, { type: "countdown-tick" })).toEqual({ status: "installing", info: info() });
    expect(reduceUpdateState(state, { type: "cancel-countdown" })).toEqual({ status: "ready", info: info() });
    expect(reduceUpdateState({ status: "installing", info: info() }, { type: "install-error", error: "open failed" })).toEqual({
      status: "ready",
      info: info(),
      error: "open failed",
    });
    expect(
      reduceUpdateState(
        { status: "installing", info: info() },
        { type: "install-error", error: "Download the update first", downloadRequired: true },
      ),
    ).toEqual({ status: "available", info: info(), error: "Download the update first" });
  });
});

describe("updateButtonView", () => {
  const context = { activeTransfers: false };
  test("idle states keep the refresh icon and explain the result", () => {
    expect(updateButtonView(idle(), context)).toMatchObject({
      icon: "refresh",
      tone: "muted",
      ariaDisabled: false,
      spinning: false,
    });
    expect(updateButtonView(idle("current"), context).label).toContain("up to date");
    expect(updateButtonView(idle("failed"), context).label).toContain("Couldn't reach");
    expect(updateButtonView({ status: "checking", startedAt: 0 }, context)).toMatchObject({
      tone: "disabled",
      ariaDisabled: true,
      spinning: true,
      label: "Checking for updates…",
    });
  });

  test("available uses the download icon and handles a missing DMG", () => {
    expect(updateButtonView({ status: "available", info: info() }, context)).toMatchObject({
      icon: "download",
      tone: "active",
      ariaDisabled: false,
      spinning: false,
      ring: null,
    });
    expect(updateButtonView({ status: "available", info: { ...info(), downloadUrl: null } }, context).label).toContain(
      "release page",
    );
    expect(updateButtonView({ status: "available", info: info(), error: "network" }, context).label).toContain("Update failed");
  });

  test("downloading exposes clamped ring progress and a percent label", () => {
    const view = updateButtonView({ status: "downloading", info: info(), received: 42, total: 100 }, context);
    expect(view).toMatchObject({ icon: "download", tone: "downloading", ring: { progress: 0.42 }, ariaDisabled: true });
    expect(view.label).toContain("42%");
    expect(updateButtonView({ status: "downloading", info: info(), received: 10, total: 0 }, context).ring).toEqual({
      progress: null,
    });
    expect(updateButtonView({ status: "downloading", info: info(), received: 200, total: 100 }, context).label).toContain(
      "100%",
    );
  });

  test("ready, countdown and installing use the apply affordance", () => {
    expect(updateButtonView({ status: "ready", info: info() }, context)).toMatchObject({
      icon: "apply",
      tone: "ready",
      ariaDisabled: false,
    });
    expect(updateButtonView({ status: "ready", info: info() }, { activeTransfers: true }).label).toContain("active transfers");
    expect(updateButtonView({ status: "countdown", info: info(), secondsLeft: 2 }, context)).toMatchObject({
      tone: "countdown",
      countdownText: "2s",
      ring: { progress: null },
      ariaDisabled: false,
    });
    expect(updateButtonView({ status: "installing", info: info() }, context)).toMatchObject({
      tone: "installing",
      ariaDisabled: true,
      label: "Opening the installer…",
    });
  });

  test("an AppImage update restarts Crane and never mentions an installer", () => {
    const appImage = {
      ...info(),
      downloadUrl: "https://github.com/framwrk/crane/releases/download/v0.12.0/crane-0.12.0.AppImage",
    };
    const label = (state: UpdateUiState, activeTransfers = false): string => updateButtonView(state, { activeTransfers }).label;
    expect(label({ status: "ready", info: appImage })).toEndWith("is ready. Click to restart Crane.");
    expect(label({ status: "ready", info: appImage }, true)).toEndWith("Click to cancel active transfers and restart Crane.");
    expect(label({ status: "ready", info: appImage, error: "no space left" })).toStartWith(
      "Couldn't install the update: no space",
    );
    expect(label({ status: "installing", info: appImage })).toBe("Restarting Crane…");
  });

  test("prerelease versions are labelled beta in actionable states", () => {
    const beta = { ...info(), prerelease: true };
    expect(updateButtonView({ status: "available", info: beta }, context).label).toContain("Crane 0.12.0 (beta) is available");
    expect(updateButtonView({ status: "downloading", info: beta, received: 42, total: 100 }, context).label).toContain(
      "Downloading Crane 0.12.0 (beta)",
    );
    expect(updateButtonView({ status: "ready", info: beta }, context).label).toContain("Crane 0.12.0 (beta) is ready");
    expect(updateButtonView({ status: "idle", result: "unknown" }, context).label).not.toContain("beta");
  });
});

describe("updateAnnouncement", () => {
  const checking: UpdateUiState = { status: "checking", startedAt: 0 };

  test("two identical completions are each announced after the cleared check start", () => {
    // First check: idle -> checking -> idle(current).
    expect(updateAnnouncement("idle", checking)).toBe("");
    expect(updateAnnouncement("checking", idle("current"))).toBe("Crane is up to date.");
    // A second check with the same outcome clears and announces again.
    expect(updateAnnouncement("idle", checking)).toBe("");
    expect(updateAnnouncement("checking", idle("current"))).toBe("Crane is up to date.");
  });

  test("a failed check is left to the toast, an update is named once", () => {
    expect(updateAnnouncement("checking", idle("failed", "offline"))).toBe("");
    expect(updateAnnouncement("checking", { status: "available", info: info("0.13.0") })).toBe("Crane 0.13.0 is available.");
  });

  test("countdown transitions keep their announcements", () => {
    expect(updateAnnouncement("ready", { status: "countdown", info: info(), secondsLeft: COUNTDOWN_SECONDS })).toBe(
      "Closing Crane in 5 seconds to update. Press the Update button to cancel.",
    );
    expect(updateAnnouncement("countdown", { status: "ready", info: info() })).toBe("Update cancelled.");
  });

  test("unrelated transitions keep the previous text", () => {
    expect(updateAnnouncement("available", { status: "available", info: info("0.13.0") })).toBeNull();
    expect(updateAnnouncement("countdown", { status: "countdown", info: info(), secondsLeft: 4 })).toBeNull();
  });
});

describe("ringDashOffset", () => {
  const circumference = 2 * Math.PI * 12.25;
  test("maps progress to the remaining dash and clamps invalid values", () => {
    expect(ringDashOffset(0, 12.25)).toBeCloseTo(circumference);
    expect(ringDashOffset(1, 12.25)).toBeCloseTo(0);
    expect(ringDashOffset(0.5, 12.25)).toBeCloseTo(circumference / 2);
    expect(ringDashOffset(null, 12.25)).toBeCloseTo(circumference);
    expect(ringDashOffset(Number.NaN, 12.25)).toBeCloseTo(circumference);
    expect(ringDashOffset(2, 12.25)).toBeCloseTo(0);
  });
});
