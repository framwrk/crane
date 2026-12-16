import {
  addPaneToFavorites,
  connectWithFavoriteSave,
  focusAfterFavoriteSave,
  paneAddFavoriteVisible,
  shouldShowAddFavorite,
} from "../src/renderer/src/store/favorite.store";
import { afterEach, expect, test } from "bun:test";
import { dismissToast, getState, setBackend, setFavoriteSavePending, setFavorites } from "../src/renderer/src/store/pane.store";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { PaneBackend } from "../src/renderer/src/store/pane.store";
import { join } from "node:path";
import { readFileSync } from "node:fs";

const originalWindow = globalThis.window;

afterEach(async () => {
  // The store is shared by every offline test file in one process; don't leave
  // toasts (and their 6 s timers) for the next file to trip over.
  for (const toast of getState().toasts) dismissToast(toast.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "none" });
  setFavorites([]);
  setFavoriteSavePending("right", false);
  setFavoriteSavePending("left", false);
  globalThis.window = originalWindow;
});

function favorite(overrides: Partial<Favorite> = {}): Favorite {
  return {
    id: "fav-1",
    name: "Example",
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    authMethod: "password",
    secretStored: true,
    colorLabel: "none",
    sortOrder: 0,
    createdAt: 0,
    ...overrides,
  };
}

function remote(sessionId: string, patch: Partial<Extract<PaneBackend, { kind: "sftp" }>> = {}): PaneBackend {
  return {
    kind: "sftp",
    protocol: "sftp",
    sessionId,
    host: "example.test",
    username: "crane",
    identity: { protocol: "sftp", host: "example.test", port: 22, username: "crane" },
    status: "connected",
    ...patch,
  } as PaneBackend;
}

function installWindow(options: {
  saveSession: (sessionId: string, localPath?: string) => Promise<{ favorite: Favorite; created: boolean }>;
  list?: () => Promise<Favorite[]>;
}): { saved: Array<{ sessionId: string; localPath?: string }>; listed: () => number } {
  const saved: Array<{ sessionId: string; localPath?: string }> = [];
  let listed = 0;
  (globalThis as { window?: unknown }).window = {
    crane: {
      favorites: {
        saveSession: (sessionId: string, localPath?: string) => {
          saved.push({ sessionId, localPath });
          return options.saveSession(sessionId, localPath);
        },
        list: () => {
          listed++;
          return options.list ? options.list() : Promise.resolve([]);
        },
      },
      // Reloading favorites also reloads bookmarks, whose state depends on them.
      bookmarks: { list: () => Promise.resolve([]) },
    },
  };
  return { saved, listed: () => listed };
}

function deferredSave(): {
  promise: Promise<{ favorite: Favorite; created: boolean }>;
  resolve: (value: { favorite: Favorite; created: boolean }) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: { favorite: Favorite; created: boolean }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ favorite: Favorite; created: boolean }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("R1: one save links both panes sharing the session and reloads with a toast", async () => {
  const pending = deferredSave();
  const window = installWindow({ saveSession: () => pending.promise, list: async () => [favorite()] });
  setBackend("right", remote("s1", { startLocalPath: "~/Box" }));
  setBackend("left", remote("s1"));

  const saving = addPaneToFavorites("right");
  expect(window.saved).toEqual([{ sessionId: "s1", localPath: "~/Box" }]);
  expect(getState().savingFavoriteSessions.has("s1")).toBe(true);

  pending.resolve({ favorite: favorite(), created: true });
  await saving;

  expect(window.listed()).toBe(1);
  expect(getState().panes.right.backend).toMatchObject({ sessionId: "s1", favoriteId: "fav-1" });
  expect(getState().panes.left.backend).toMatchObject({ sessionId: "s1", favoriteId: "fav-1" });
  expect(getState().favorites.map((row) => row.id)).toEqual(["fav-1"]);
  expect(getState().toasts.at(-1)?.message).toBe("Added “Example” to Favorites");
  expect(getState().toasts.at(-1)?.kind).toBe("info");
  expect(getState().savingFavoriteSessions.has("s1")).toBe(false);
});

test("R2: a stale star (created false) links silently", async () => {
  const window = installWindow({
    saveSession: async () => ({ favorite: favorite({ id: "existing" }), created: false }),
    list: async () => [favorite({ id: "existing" })],
  });
  setBackend("right", remote("s2"));
  const before = getState().toasts.length;

  await addPaneToFavorites("right");

  expect(window.listed()).toBe(1);
  expect(getState().panes.right.backend).toMatchObject({ favoriteId: "existing" });
  expect(getState().toasts.length).toBe(before);
});

test("R3: a failure keeps the star, shows one error toast and clears the saving flag", async () => {
  installWindow({
    saveSession: async () => {
      throw new Error("The connection has closed");
    },
  });
  setBackend("right", remote("s3"));
  setFavorites([]);

  await addPaneToFavorites("right");

  const backend = getState().panes.right.backend;
  expect(backend.kind === "sftp" ? backend.favoriteId : "unexpected").toBeUndefined();
  expect(getState().toasts.at(-1)?.message).toBe("Couldn’t add to Favorites: The connection has closed");
  expect(getState().toasts.at(-1)?.kind).toBe("error");
  expect(getState().savingFavoriteSessions.has("s3")).toBe(false);
  expect(getState().favorites).toEqual([]);
});

test("R4: a double click while saving sends one call", async () => {
  const pending = deferredSave();
  const window = installWindow({ saveSession: () => pending.promise, list: async () => [favorite()] });
  setBackend("right", remote("s4"));
  const before = getState().toasts.filter((toast) => toast.message.startsWith("Added “")).length;

  const first = addPaneToFavorites("right");
  const second = addPaneToFavorites("right");
  expect(window.saved).toHaveLength(1);

  pending.resolve({ favorite: favorite(), created: true });
  await Promise.all([first, second]);
  expect(window.saved).toHaveLength(1);
  expect(getState().toasts.filter((toast) => toast.message.startsWith("Added “")).length).toBe(before + 1);
});

test("R5: the star predicate follows status and the same-connection rule", () => {
  const connected = remote("s5");
  expect(shouldShowAddFavorite(connected, [])).toBe(true);

  for (const status of ["connecting", "reconnecting", "disconnected"] as const) {
    expect(shouldShowAddFavorite(remote("s5", { status }), [])).toBe(false);
  }
  expect(shouldShowAddFavorite({ kind: "local" }, [])).toBe(false);

  // Quick Connect to a saved server: identity matches, even without favoriteId.
  expect(shouldShowAddFavorite(connected, [favorite()])).toBe(false);

  // A Favorite edited so it no longer matches brings the star back.
  expect(shouldShowAddFavorite(connected, [favorite({ username: "other" })])).toBe(true);

  // Deleting the matching Favorite also brings it back.
  expect(shouldShowAddFavorite(connected, [])).toBe(true);
});

test("R6: the star waits until the connect flow's Save as Favorite has finished", () => {
  const connected = remote("s6");
  expect(shouldShowAddFavorite(connected, [], getState().favoriteSavePanes.has("right"))).toBe(true);

  setFavoriteSavePending("right", true);
  expect(shouldShowAddFavorite(connected, [], getState().favoriteSavePanes.has("right"))).toBe(false);
  expect(shouldShowAddFavorite(remote("s6", { status: "connected" }), [], getState().favoriteSavePanes.has("left"))).toBe(true);

  setFavoriteSavePending("right", false);
  expect(shouldShowAddFavorite(connected, [], getState().favoriteSavePanes.has("right"))).toBe(true);
});

test("R7: focus moves to More only after a successful save that owned focus", () => {
  let focused = 0;
  const more = { focus: () => void focused++ } as unknown as HTMLButtonElement;

  // A failed save keeps focus on the still-visible star.
  focusAfterFavoriteSave(false, true, more);
  expect(focused).toBe(0);
  // A save that did not own focus (e.g. one triggered without a click) leaves More alone.
  focusAfterFavoriteSave(true, false, more);
  expect(focused).toBe(0);
  // Enter or a click on the star: it unmounts, so focus lands on More.
  focusAfterFavoriteSave(true, true, more);
  expect(focused).toBe(1);
  focusAfterFavoriteSave(true, true, null);
  expect(focused).toBe(1);
});

test("R8: the connect save gate covers only the target pane until the save settles", async () => {
  const pending = deferredSave();
  let connectFinished = false;
  const flow = connectWithFavoriteSave(
    "right",
    async () => {
      connectFinished = true;
    },
    () => pending.promise.then((result) => result.favorite),
  );

  // The gate is on before the save resolves, and the other pane is untouched.
  expect(connectFinished).toBe(true);
  expect(getState().favoriteSavePanes.has("right")).toBe(true);
  expect(getState().favoriteSavePanes.has("left")).toBe(false);

  pending.resolve({ favorite: favorite(), created: true });
  await flow;
  expect(getState().favoriteSavePanes.has("right")).toBe(false);
});

test("R9: the connect save gate clears when connecting fails or the save returns null", async () => {
  let saves = 0;
  await expect(
    connectWithFavoriteSave(
      "right",
      async () => {
        throw new Error("connect failed");
      },
      async () => {
        saves++;
        return favorite();
      },
    ),
  ).rejects.toThrow("connect failed");
  expect(saves).toBe(0);
  expect(getState().favoriteSavePanes.has("right")).toBe(false);

  await connectWithFavoriteSave(
    "left",
    async () => {},
    async () => {
      saves++;
      return null;
    },
  );
  expect(saves).toBe(1);
  expect(getState().favoriteSavePanes.has("left")).toBe(false);
});

test("R10: the pane gate honours the save gate only for its own pane", () => {
  const connected = remote("s10");
  expect(paneAddFavoriteVisible(connected, [], new Set(["left"]), "right")).toBe(true);
  expect(paneAddFavoriteVisible(connected, [], new Set(["right"]), "right")).toBe(false);
  expect(paneAddFavoriteVisible(connected, [], new Set(["right"]), "left")).toBe(true);
  expect(paneAddFavoriteVisible(connected, [favorite()], new Set(), "right")).toBe(false);
});

test("R11: the pane header feeds its own pane's save gate into the visibility helper", () => {
  // No DOM harness runs offline, so pin the one-line wiring that a JSX-level
  // regression would otherwise drop silently; R10 covers the helper's logic.
  const pane = readFileSync(join(import.meta.dir, "..", "src/renderer/src/components/browser/Pane.tsx"), "utf8");
  expect(pane).toMatch(/paneAddFavoriteVisible\(\s*remote,\s*app\.favorites,\s*app\.favoriteSavePanes,\s*paneId\s*\)/);
});
