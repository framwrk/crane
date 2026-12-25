import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  dismissToast,
  getState,
  initApp,
  invokeOrToast,
  loadVolumes,
  setBackend,
  setShowHidden,
} from "../src/renderer/src/store/pane.store";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { favoriteContextMenu } from "../src/renderer/src/store/favorite.store";
import { getPreferences } from "../src/renderer/src/store/preferences.store";

let homeDirImpl: () => Promise<string> = async () => "/Users/tester";
let knownFoldersImpl: () => Promise<Record<string, string>> = async () => ({
  home: "/Users/tester",
  desktop: "/Users/tester/Desktop",
  documents: "/Users/tester/Documents",
  downloads: "/Users/tester/Downloads",
});
let volumesImpl: () => Promise<unknown[]> = async () => [];
let prefsGetImpl: () => Promise<typeof DEFAULT_PREFERENCES> = async () => ({ ...DEFAULT_PREFERENCES });
let prefsSetImpl: (patch: Record<string, unknown>) => Promise<typeof DEFAULT_PREFERENCES> = async (patch) => ({
  ...DEFAULT_PREFERENCES,
  ...patch,
});
let listImpl: (path: string) => Promise<{ path: string; entries: unknown[]; availBytes: null }> = async (path) => ({
  path,
  entries: [],
  availBytes: null,
});
let contextMenuImpl: () => Promise<string | null> = async () => null;

const originalWindow = (globalThis as { window?: unknown }).window;

const fakeWindow = {
  addEventListener: () => {},
  crane: {
    fs: {
      homeDir: () => homeDirImpl(),
      knownFolders: () => knownFoldersImpl(),
      volumes: () => volumesImpl(),
      list: (path: string) => listImpl(path),
      onChanged: () => () => {},
      watch: async () => true,
    },
    prefs: {
      get: () => prefsGetImpl(),
      set: (patch: Record<string, unknown>) => prefsSetImpl(patch),
      onChange: () => () => {},
    },
    ui: {
      contextMenu: () => contextMenuImpl(),
    },
    folderSize: {
      invalidate: async () => {},
    },
  },
};

const flushMicrotasks = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 10));
};

function clearToasts(): void {
  for (const toast of [...getState().toasts]) dismissToast(toast.id);
}

describe("Q25: Renderer IPC rejection handling", () => {
  beforeEach(() => {
    (globalThis as unknown as { window: unknown }).window = fakeWindow;
    setBackend("left", { kind: "local" });
    homeDirImpl = async () => "/Users/tester";
    knownFoldersImpl = async () => ({
      home: "/Users/tester",
      desktop: "/Users/tester/Desktop",
      documents: "/Users/tester/Documents",
      downloads: "/Users/tester/Downloads",
    });
    volumesImpl = async () => [];
    prefsGetImpl = async () => ({ ...DEFAULT_PREFERENCES });
    prefsSetImpl = async (patch) => ({ ...DEFAULT_PREFERENCES, ...patch });
    listImpl = async (path) => ({ path, entries: [], availBytes: null });
    contextMenuImpl = async () => null;
    clearToasts();
  });

  afterAll(() => {
    (globalThis as { window?: unknown }).window = originalWindow;
  });

  test("initApp handles volumes() rejection with an error toast instead of throwing", async () => {
    volumesImpl = async () => {
      throw new Error("volumes IPC failed");
    };

    await expect(initApp()).resolves.toBeUndefined();
    expect(getState().panes.left.cwd).toBe("/Users/tester");
    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("volumes IPC failed"))).toBe(true);
  });

  test("initApp handles prefs.get() rejection with an error toast instead of throwing", async () => {
    prefsGetImpl = async () => {
      throw new Error("prefs IPC failed");
    };

    await expect(initApp()).resolves.toBeUndefined();
    expect(getState().panes.left.cwd).toBe("/Users/tester");
    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("prefs IPC failed"))).toBe(true);
  });

  test("initApp handles homeDir() rejection by showing pane error and toast", async () => {
    homeDirImpl = async () => {
      throw new Error("homeDir IPC failed");
    };

    await expect(initApp()).resolves.toBeUndefined();
    expect(getState().panes.left.error?.message).toContain("homeDir IPC failed");
    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("homeDir IPC failed"))).toBe(true);
  });

  test("loadVolumes catches IPC rejection and shows an error toast", async () => {
    volumesImpl = async () => {
      throw new Error("disk scan failed");
    };

    loadVolumes();
    await flushMicrotasks();

    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("disk scan failed"))).toBe(true);
  });

  test("setShowHidden catches prefs.set rejection and shows an error toast", async () => {
    prefsSetImpl = async () => {
      throw new Error("prefs write failed");
    };

    setShowHidden(!getPreferences().showHidden);
    await flushMicrotasks();

    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("prefs write failed"))).toBe(true);
  });

  test("favoriteContextMenu catches IPC rejection and shows an error toast", async () => {
    contextMenuImpl = async () => {
      throw new Error("context menu failed");
    };
    const favorite: Favorite = {
      id: "fav-1",
      name: "Prod",
      protocol: "sftp",
      host: "prod.example.com",
      port: 22,
      username: "deploy",
      authMethod: "key",
      secretStored: false,
      colorLabel: "none",
      sortOrder: 0,
      createdAt: 0,
    };

    const result = await favoriteContextMenu(favorite);
    expect(result).toBeNull();
    expect(getState().toasts.some((t) => t.kind === "error" && t.message.includes("context menu failed"))).toBe(true);
  });

  test("invokeOrToast returns value on success and returns null with an error toast on rejection", async () => {
    expect(await invokeOrToast(Promise.resolve(42), "Load")).toBe(42);
    expect(getState().toasts.filter((t) => !t.exiting)).toHaveLength(0);

    const failed = await invokeOrToast(Promise.reject(new Error("boom")), "Save failed");
    expect(failed).toBeNull();
    expect(getState().toasts.some((t) => !t.exiting && t.kind === "error" && t.message === "Save failed: boom")).toBe(true);
  });
});
