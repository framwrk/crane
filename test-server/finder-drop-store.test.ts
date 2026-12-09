import { afterEach, expect, test } from "bun:test";
import { dismissToast, getState, navigate, setBackend } from "../src/renderer/src/store/pane.store";
import type { DirListing } from "../src/shared/fs/fs.types";
import type { LocalDropIdentity } from "../src/shared/ipc/ipc-api.types";
import type { TransferRequest } from "../src/shared/transfer/transfer.types";
import { enqueueLocalPaths } from "../src/renderer/src/store/transfer.store";

const originalWindow = (globalThis as { window?: unknown }).window;

function listing(path: string): DirListing {
  return { path, entries: [], availBytes: null };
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
  const identity: LocalDropIdentity = { sameFolder: [], containers: [] };
  (globalThis as { window?: unknown }).window = {
    crane: {
      fs: { list: async (path: string) => listing(path) },
      transfer: {
        localDropIdentity: async () => identity,
        enqueue: async (): Promise<string> => {
          throw new Error("root-only drop must not enqueue");
        },
      },
    },
  };

  setBackend("left", { kind: "local" });
  expect(await navigate("left", "/tmp/finder-dest")).toBe(true);
  await enqueueLocalPaths("left", ["/"]);
  expect(getState().toasts.map((toast) => toast.message)).toContain("Only files and folders from Finder can be dropped here");
});
