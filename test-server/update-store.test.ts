import type { UpdateDownloadState, UpdateInfo } from "../src/shared/update/update.types";
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test";
import { dismissToast, getState } from "../src/renderer/src/store/pane.store";
import type { IpcResult } from "../src/shared/ipc/ipc.types";
import { UPDATE_ERROR_CODES } from "../src/shared/update/update.types";

const info: UpdateInfo = {
  version: "0.12.0",
  url: "https://github.com/framwrk/crane/releases/tag/v0.12.0",
  prerelease: false,
  downloadUrl: "https://github.com/framwrk/crane/releases/download/v0.12.0/crane-0.12.0.dmg",
  notes: null,
};

let availableCallback: ((update: UpdateInfo) => void) | null = null;
let downloadCallback: ((state: UpdateDownloadState) => void) | null = null;
let subscriptionCount = 0;
let downloadImpl: (update: UpdateInfo) => Promise<IpcResult<string>> = async () => ({
  ok: true,
  value: "/tmp/crane-0.12.0.dmg",
});
let installImpl: (version: string) => Promise<IpcResult<void>> = async () => ({ ok: true, value: undefined });
let openExternalImpl: (url: string) => Promise<void> = async () => {};
let checkResultImpl: () => Promise<UpdateInfo | null> = async () => null;
const calls = {
  checkForUpdate: 0,
  downloadUpdate: [] as UpdateInfo[],
  installUpdate: [] as string[],
  openExternal: [] as string[],
};

const fakeWindow = {
  crane: {
    app: {
      onUpdateAvailable: (callback: (update: UpdateInfo) => void): (() => void) => {
        subscriptionCount += 1;
        availableCallback = callback;
        return () => {
          availableCallback = null;
        };
      },
      onUpdateDownloadState: (callback: (state: UpdateDownloadState) => void): (() => void) => {
        subscriptionCount += 1;
        downloadCallback = callback;
        return () => {
          downloadCallback = null;
        };
      },
      checkForUpdate: async (): Promise<UpdateInfo | null> => {
        calls.checkForUpdate += 1;
        return checkResultImpl();
      },
      downloadUpdate: (update: UpdateInfo): Promise<IpcResult<string>> => {
        calls.downloadUpdate.push(update);
        return downloadImpl(update);
      },
      installUpdate: (version: string): Promise<IpcResult<void>> => {
        calls.installUpdate.push(version);
        return installImpl(version);
      },
      openExternal: (url: string): Promise<void> => {
        calls.openExternal.push(url);
        return openExternalImpl(url);
      },
    },
  },
};

const originalWindow = (globalThis as { window?: unknown }).window;
let store: typeof import("../src/renderer/src/store/update.store");

async function reachReady(): Promise<void> {
  availableCallback?.(info);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
  await store.startDownload();
  downloadCallback?.({ status: "done", version: info.version, receivedBytes: 0, totalBytes: 0 });
  expect(store.getUpdateState()).toEqual({ status: "ready", info });
}

beforeAll(async () => {
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  store = await import("../src/renderer/src/store/update.store");
  store.initUpdateEvents();
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(0);
  store.previewUpdateState(null);
  downloadImpl = async () => ({ ok: true, value: "/tmp/crane-0.12.0.dmg" });
  installImpl = async () => ({ ok: true, value: undefined });
  openExternalImpl = async () => {};
  checkResultImpl = async () => null;
  calls.checkForUpdate = 0;
  calls.downloadUpdate = [];
  calls.installUpdate = [];
  calls.openExternal = [];
});

afterEach(() => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  jest.advanceTimersByTime(200);
  jest.useRealTimers();
});

afterAll(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as unknown as { window: unknown }).window = originalWindow;
});

test("update events subscribe once even when startup runs again", () => {
  const bound = subscriptionCount;
  expect(bound).toBe(2);
  store.initUpdateEvents();
  store.initUpdateEvents();
  expect(subscriptionCount).toBe(bound);
});

test("cancel clears the countdown interval and restart starts a single timer", async () => {
  await reachReady();
  store.activateUpdateButton();
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 5 });

  // A double-click on Ready must not immediately cancel the countdown.
  store.cancelInstall();
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 5 });
  jest.advanceTimersByTime(299);
  store.cancelInstall();
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 5 });
  jest.advanceTimersByTime(1);
  store.cancelInstall();
  expect(store.getUpdateState()).toEqual({ status: "ready", info });

  jest.advanceTimersByTime(10_000);
  expect(calls.installUpdate).toEqual([]);
  expect(store.getUpdateState()).toEqual({ status: "ready", info });

  store.activateUpdateButton();
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 5 });
  jest.advanceTimersByTime(1_000);
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 4 });
  jest.advanceTimersByTime(1_000);
  expect(store.getUpdateState()).toEqual({ status: "countdown", info, secondsLeft: 3 });
});

test("a download failure shows exactly one toast across broadcast and rejection", async () => {
  availableCallback?.(info);
  const before = getState().toasts.length;
  let rejectDownload!: (error: Error) => void;
  downloadImpl = () =>
    new Promise((_resolve, reject) => {
      rejectDownload = reject;
    });

  const pending = store.startDownload();
  expect(store.getUpdateState().status).toBe("downloading");
  downloadCallback?.({
    status: "error",
    version: info.version,
    receivedBytes: 0,
    totalBytes: 0,
    error: "network unavailable",
  });
  rejectDownload(new Error("network unavailable"));
  await pending;

  expect(store.getUpdateState()).toEqual({
    status: "available",
    info,
    error: "network unavailable",
  });
  expect(getState().toasts.length - before).toBe(1);
});

test("an install error that needs a new download returns to available", async () => {
  await reachReady();
  installImpl = async () => ({
    ok: false,
    error: {
      code: UPDATE_ERROR_CODES.downloadRequired,
      message: "The downloaded update is missing. Download it again.",
    },
  });
  const before = getState().toasts.length;

  store.activateUpdateButton();
  jest.advanceTimersByTime(5_000);
  await Promise.resolve();
  await Promise.resolve();

  expect(calls.installUpdate).toEqual([info.version]);
  expect(store.getUpdateState()).toEqual({
    status: "available",
    info,
    error: "The downloaded update is missing. Download it again.",
  });
  expect(getState().toasts.length - before).toBe(1);
});

test("a busy download result surfaces the message and returns to available", async () => {
  availableCallback?.(info);
  const message = "Crane 0.13.0 is already downloading. Wait for it to finish before trying 0.12.0.";
  downloadImpl = async () => ({ ok: false, error: { code: UPDATE_ERROR_CODES.busy, message } });
  const before = getState().toasts.length;

  await store.startDownload();

  expect(store.getUpdateState()).toEqual({ status: "available", info, error: message });
  expect(getState().toasts.length - before).toBe(1);
  expect(getState().toasts.at(-1)?.message).toBe(`Couldn't start the download: ${message}`);
});

test("a failed release-page open shows one error toast and stays available", async () => {
  const noDmg = { ...info, downloadUrl: null };
  availableCallback?.(noDmg);
  openExternalImpl = async () => {
    throw new Error("no browser available");
  };
  const before = getState().toasts.length;

  await store.startDownload();

  expect(store.getUpdateState()).toEqual({ status: "available", info: noDmg });
  expect(calls.openExternal).toEqual([noDmg.url]);
  expect(getState().toasts.length - before).toBe(1);
});

test("preview mode ignores real update events and blocks checks", async () => {
  store.previewUpdateState({ status: "ready", info });
  const newer = { ...info, version: "0.13.0" };

  availableCallback?.(newer);
  downloadCallback?.({ status: "error", version: info.version, receivedBytes: 0, totalBytes: 0, error: "ignored" });
  await store.checkForUpdates();
  await store.startDownload();

  expect(store.getUpdateState()).toEqual({ status: "ready", info });
  expect(calls.checkForUpdate).toBe(0);
  expect(calls.downloadUpdate).toEqual([]);
});

test("a current result holds the checking state for the two-second minimum", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const pending = store.checkForUpdates();
  expect(store.getUpdateState()).toEqual({ status: "checking", startedAt: 0 });
  jest.advanceTimersByTime(100);
  release(null);
  await pending;

  jest.advanceTimersByTime(1899);
  expect(store.getUpdateState()).toEqual({ status: "checking", startedAt: 0 });
  jest.advanceTimersByTime(1);
  expect(store.getUpdateState()).toEqual({ status: "idle", result: "current" });
});

test("an update found during the check stops the spin at once", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(100);
  release(info);
  await pending;

  expect(store.getUpdateState()).toEqual({ status: "available", info });
  jest.advanceTimersByTime(3000);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
});

test("a late current result still lands after its rounded-up hold", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(2300);
  release(null);
  await pending;

  expect(store.getUpdateState()).toEqual({ status: "checking", startedAt: 0 });
  jest.advanceTimersByTime(699);
  expect(store.getUpdateState().status).toBe("checking");
  jest.advanceTimersByTime(1);
  expect(store.getUpdateState()).toEqual({ status: "idle", result: "current" });
});

test("a rejected check shows the failure toast once, after the hold", async () => {
  let reject!: (error: Error) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((_resolve, rejectFn) => (reject = rejectFn));
  const before = getState().toasts.length;

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(100);
  reject(new Error("offline"));
  await pending;

  expect(store.getUpdateState()).toEqual({ status: "checking", startedAt: 0 });
  expect(getState().toasts.length - before).toBe(0);
  jest.advanceTimersByTime(1900);
  expect(store.getUpdateState()).toEqual({ status: "idle", result: "failed", error: "offline" });
  expect(getState().toasts.length - before).toBe(1);
  expect(getState().toasts.at(-1)?.message).toBe("Couldn't check for updates: offline");
});

test("every settled click runs a new check and clicks during the spin are ignored", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const first = store.checkForUpdates();
  store.activateUpdateButton();
  expect(calls.checkForUpdate).toBe(1);
  jest.advanceTimersByTime(100);
  release(null);
  await first;
  jest.advanceTimersByTime(2000);
  expect(store.getUpdateState()).toEqual({ status: "idle", result: "current" });

  const second = store.checkForUpdates();
  release(null);
  await second;
  jest.advanceTimersByTime(2000);
  expect(store.getUpdateState()).toEqual({ status: "idle", result: "current" });
  expect(calls.checkForUpdate).toBe(2);
});

test("an auto update arriving during the hold wins over the pending result", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(100);
  release(null);
  await pending;

  availableCallback?.(info);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
  jest.advanceTimersByTime(3000);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
});

test("an auto update during the hold suppresses the rejected check's toast", async () => {
  let reject!: (error: Error) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((_resolve, rejectFn) => (reject = rejectFn));
  const before = getState().toasts.length;

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(100);
  reject(new Error("offline"));
  await pending;

  expect(store.getUpdateState()).toEqual({ status: "checking", startedAt: 0 });
  availableCallback?.(info);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
  jest.advanceTimersByTime(3000);
  expect(store.getUpdateState()).toEqual({ status: "available", info });
  expect(getState().toasts.length - before).toBe(0);
});

test("previewing during the hold invalidates the pending result", async () => {
  let release!: (result: UpdateInfo | null) => void;
  checkResultImpl = () => new Promise<UpdateInfo | null>((resolve) => (release = resolve));

  const pending = store.checkForUpdates();
  jest.advanceTimersByTime(100);
  release(null);
  await pending;

  store.previewUpdateState({ status: "ready", info });
  jest.advanceTimersByTime(5000);
  expect(store.getUpdateState()).toEqual({ status: "ready", info });
});
