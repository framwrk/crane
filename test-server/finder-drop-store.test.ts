import { afterEach, expect, test } from "bun:test";
import { dismissToast, getState, navigate, setBackend } from "../src/renderer/src/store/pane.store";
import type { DirListing } from "../src/shared/fs/fs.types";
import type { LocalDropIdentity } from "../src/shared/ipc/ipc-api.types";
import type { TransferRequest } from "../src/shared/transfer/transfer.types";
import { enqueueLocalPaths } from "../src/renderer/src/store/transfer.store";
import { platform } from "../src/shared/platform/platform.utils";

const originalWindow = (globalThis as { window?: unknown }).window;
const dest = "/tmp/finder-dest";
const infoToast = `Only files and folders from ${platform.fileManager} can be dropped here`;
const selfToast = "Can't copy a folder into itself";
const unreadableToast = "Couldn't read the destination folder";

function listing(path: string): DirListing {
  return { path, entries: [], availBytes: null };
}

function mockCrane(identity: () => Promise<LocalDropIdentity>, enqueue: (request: TransferRequest) => Promise<string>): void {
  (globalThis as { window?: unknown }).window = {
    crane: {
      fs: { list: async (path: string) => listing(path) },
      transfer: { localDropIdentity: identity, enqueue },
    },
  };
}

async function openLocalDest(): Promise<void> {
  setBackend("left", { kind: "local" });
  expect(await navigate("left", dest)).toBe(true);
}

function freshToasts(before: number): string[] {
  return getState()
    .toasts.slice(before)
    .map((toast) => toast.message);
}

afterEach(() => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "none" });
  (globalThis as { window?: unknown }).window = originalWindow;
});

test("a mid-drop backend change does not redirect later groups", async () => {
  const requests: TransferRequest[] = [];
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });

  (globalThis as { window?: unknown }).window = {
    crane: {
      sftp: { list: async (_sessionId: string, path: string) => listing(path) },
      transfer: {
        enqueue: async (request: TransferRequest): Promise<string> => {
          requests.push(request);
          if (requests.length === 1) await first;
          return `job-${requests.length}`;
        },
      },
    },
  };

  setBackend("right", {
    kind: "sftp",
    protocol: "sftp",
    sessionId: "session-1",
    host: "example.test",
    username: "crane",
    identity: { protocol: "sftp", host: "example.test", port: 22, username: "crane" },
    status: "connected",
  });
  expect(await navigate("right", "/remote")).toBe(true);

  const pending = enqueueLocalPaths("right", ["/source/a.txt", "/other/b.txt"], "/remote/dest");
  for (let i = 0; i < 100 && requests.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(requests).toHaveLength(1);
  setBackend("right", { kind: "local" });
  release();
  await pending;

  expect(requests).toHaveLength(2);
  for (const request of requests) expect(request.to).toEqual({ kind: "sftp", sessionId: "session-1" });
});

test("a root-only drop reports the Finder info toast", async () => {
  mockCrane(
    async () => ({ resolved: true, sameFolder: [], containers: [] }),
    async () => {
      throw new Error("root-only drop must not enqueue");
    },
  );
  await openLocalDest();
  const before = getState().toasts.length;
  await enqueueLocalPaths("left", ["/"]);
  expect(freshToasts(before)).toEqual([infoToast]);
});

test("an unresolved destination refuses the drop", async () => {
  const requests: TransferRequest[] = [];
  mockCrane(
    async () => ({ resolved: false, sameFolder: [], containers: [] }),
    async (request) => {
      requests.push(request);
      return "job";
    },
  );
  await openLocalDest();
  const before = getState().toasts.length;
  await enqueueLocalPaths("left", ["/source/a.txt"]);
  expect(requests).toEqual([]);
  expect(freshToasts(before)).toEqual([unreadableToast]);
});

test("an identity failure refuses the drop", async () => {
  const requests: TransferRequest[] = [];
  mockCrane(
    async () => {
      throw new Error("identity unavailable");
    },
    async (request) => {
      requests.push(request);
      return "job";
    },
  );
  await openLocalDest();
  const before = getState().toasts.length;
  await enqueueLocalPaths("left", ["/source/a.txt"]);
  expect(requests).toEqual([]);
  expect(freshToasts(before)).toEqual([unreadableToast]);
});

test("identity matches are filtered and a container toasts", async () => {
  const requests: TransferRequest[] = [];
  mockCrane(
    async () => ({ resolved: true, sameFolder: ["/source/a.txt"], containers: ["/source/F"] }),
    async (request) => {
      requests.push(request);
      return "job";
    },
  );
  await openLocalDest();
  const before = getState().toasts.length;
  await enqueueLocalPaths("left", ["/source/a.txt", "/source/F"]);
  expect(requests).toEqual([]);
  expect(freshToasts(before)).toEqual([selfToast]);
});
