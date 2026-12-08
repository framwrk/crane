import type { UpdateDownloadState, UpdateInfo } from "../src/shared/update/update.types";
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, test } from "bun:test";
import { dismissToast, getState } from "../src/renderer/src/store/pane.store";
import type { IpcResult } from "../src/shared/ipc/ipc.types";
import { UPDATE_ERROR_CODES } from "../src/shared/update/update.types";

const info: UpdateInfo = {
  version: "0.12.0",
  url: "https://github.com/framwrk/crane/releases/tag/v0.12.0",
  prerelease: false,
  dmgUrl: "https://github.com/framwrk/crane/releases/download/v0.12.0/crane-0.12.0.dmg",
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
        return null;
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
    new Promise<string>((_resolve, reject) => {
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
  const noDmg = { ...info, dmgUrl: null };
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
