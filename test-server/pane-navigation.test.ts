import type { DirListing, Entry } from "../src/shared/fs/fs.types";
import { afterEach, expect, test } from "bun:test";
import {
  dismissToast,
  endConnection,
  getState,
  goUp,
  initLiveRefresh,
  navigate,
  refresh,
  requestAutoRefresh,
  selectAll,
  setBackend,
  setFavorites,
  setPaneTerminal,
  setRenaming,
  toggleSelect,
} from "../src/renderer/src/store/pane.store";
import type { Bookmark } from "../src/shared/bookmark/bookmark.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { cancelConnection } from "../src/renderer/src/store/sftp.store";
import { connectionIdentityFromFavorite } from "../src/shared/favorite/favorite.utils";
import { openBookmark } from "../src/renderer/src/store/bookmark.store";

const originalWindow = globalThis.window;

afterEach(() => {
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "none" });
  globalThis.window = originalWindow;
});

function entry(name: string, patch: Partial<Entry> = {}): Entry {
  return {
    name,
    path: `/tmp/q/${name}`,
    kind: "file",
    size: 1,
    mtimeMs: 1,
    mode: 0o644,
    hidden: false,
    ...patch,
  };
}

function installWindow(list: (path: string) => Promise<DirListing>): { listings: string[] } {
  const listings: string[] = [];
  globalThis.window = {
    crane: {
      fs: {
        list: (path: string) => {
          listings.push(path);
          return list(path);
        },
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return { listings };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pendingListing(): {
  resolve: (listing: DirListing) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (listing: DirListing) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<DirListing>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  globalThis.window = { crane: { sftp: { list: () => pending } } } as unknown as Window & typeof globalThis;
  setBackend("right", {
    kind: "sftp",
    protocol: "sftp",
    sessionId: "old-session",
    host: "localhost",
    username: "crane",
    identity: { protocol: "sftp", host: "localhost", port: 22, username: "crane" },
    status: "connected",
  });
  return { resolve, reject };
}

test.if(process.platform === "win32")("go up from a Windows folder stops at the drive", async () => {
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "C:/Users/crane");
  for (let i = 0; i < 3; i++) {
    goUp("left");
    await wait(0);
  }
  expect(getState().panes.left.cwd).toBe("C:/");
  expect(listings).toEqual(["C:/Users/crane", "C:/Users", "C:/"]);
});

test("disconnect discards a pending listing and clears loading", async () => {
  const pending = pendingListing();
  const navigation = navigate("right", "/old-server");
  expect(getState().panes.right.loading).toBe(true);

  setBackend("right", { kind: "none" });
  expect(getState().panes.right.loading).toBe(false);
  pending.resolve({ path: "/old-server", entries: [], availBytes: null });

  expect(await navigation).toBe(false);
  expect(getState().panes.right.cwd).toBe("");
  expect(getState().panes.right.history).toEqual([]);
});

test("replacing a backend discards the old listing's error", async () => {
  const pending = pendingListing();
  const navigation = navigate("right", "/old-server");
  setBackend("right", { kind: "local" });
  pending.reject(new Error("Old session closed"));

  expect(await navigation).toBe(false);
  expect(getState().panes.right.error).toBeNull();
  expect(getState().panes.right.loading).toBe(false);
});

test("quiet navigate keeps loading off and emits nothing for an identical listing", async () => {
  const entries = [entry("a.txt")];
  const { listings } = installWindow(async (path) => ({ path, entries, availBytes: 3 }));
  setBackend("left", { kind: "local" });
  expect(await navigate("left", "/tmp/q")).toBe(true);
  const before = getState().panes.left;

  expect(await navigate("left", "/tmp/q", "none", undefined, { quiet: true })).toBe(true);
  expect(listings).toHaveLength(2);
  expect(getState().panes.left).toBe(before);
  expect(getState().panes.left.loading).toBe(false);
  expect(getState().panes.left.error).toBeNull();
});

test("a quiet failure keeps the listing, the selection and a null error", async () => {
  let fail = false;
  const { listings } = installWindow(async (path) => {
    if (fail) throw new Error("gone");
    return { path, entries: [entry("a.txt")], availBytes: 1 };
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  toggleSelect("left", "a.txt");
  fail = true;

  expect(await navigate("left", "/tmp/q", "none", undefined, { quiet: true })).toBe(false);
  await wait(20);
  expect(listings).toHaveLength(2);
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt"]);
  expect(getState().panes.left.selected.has("a.txt")).toBe(true);
  expect(getState().panes.left.error).toBeNull();
  expect(getState().panes.left.loading).toBe(false);
});

test("a quiet listing change keeps surviving selection and focus", async () => {
  let entries = [entry("a.txt"), entry("b.txt")];
  installWindow(async (path) => ({ path, entries, availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  toggleSelect("left", "a.txt");
  entries = [entry("a.txt"), entry("b.txt"), entry("c.txt")];

  await navigate("left", "/tmp/q", "none", undefined, { quiet: true });
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt", "b.txt", "c.txt"]);
  expect(getState().panes.left.selected.has("a.txt")).toBe(true);
  expect(getState().panes.left.focused).toBe("a.txt");
});

test("requestAutoRefresh coalesces a burst into one quiet listing", async () => {
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;

  for (let i = 0; i < 5; i++) requestAutoRefresh("left");
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);
  expect(getState().panes.left.loading).toBe(false);
});

test("auto refresh waits for a rename to finish and skips terminal view", async () => {
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;

  setRenaming("left", "a.txt");
  requestAutoRefresh("left");
  await wait(350);
  expect(listings).toHaveLength(0);
  setRenaming("left", null);
  await wait(500);
  expect(listings).toEqual(["/tmp/q"]);

  listings.length = 0;
  setPaneTerminal("left", { view: "terminal" });
  requestAutoRefresh("left");
  await wait(400);
  expect(listings).toHaveLength(0);
  setPaneTerminal("left", { view: "files" });
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);
});

test("local panes watch the shown folder and stop when the backend goes remote", async () => {
  const watches: Array<[string, string | null]> = [];
  let changed: ((e: { path: string; closed?: boolean }) => void) | undefined;
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  (
    globalThis.window as unknown as { crane: { fs: { watch: unknown; onChanged: unknown } }; addEventListener: unknown }
  ).crane.fs.watch = async (id: string, path: string | null) => {
    watches.push([id, path]);
  };
  (globalThis.window as unknown as { crane: { fs: { onChanged: unknown } } }).crane.fs.onChanged = (
    cb: (e: { path: string; closed?: boolean }) => void,
  ) => {
    changed = cb;
    return () => {};
  };
  (globalThis.window as unknown as { addEventListener: unknown }).addEventListener = () => {};

  initLiveRefresh();
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  expect(watches).toEqual([["left", "/tmp/q"]]);

  listings.length = 0;
  changed?.({ path: "/tmp/q" });
  await wait(400);
  expect(listings).toEqual(["/tmp/q"]);

  // Main reports the watcher closed (it errored or the folder went away).
  // The renderer forgets it, the quiet re-list is identical, and that list
  // still arms a fresh watcher.
  watches.length = 0;
  listings.length = 0;
  changed?.({ path: "/tmp/q", closed: true });
  await wait(400);
  expect(watches).toEqual([["left", "/tmp/q"]]);
  expect(listings).toEqual(["/tmp/q"]);

  setBackend("left", { kind: "none" });
  expect(watches).toEqual([
    ["left", "/tmp/q"],
    ["left", null],
  ]);
});

test("a watch that cannot arm settles and retries only on a later listing", async () => {
  const watches: Array<[string, string | null]> = [];
  const { listings } = installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  (globalThis.window as unknown as { crane: { fs: { watch: unknown } } }).crane.fs.watch = async (
    id: string,
    path: string | null,
  ) => {
    watches.push([id, path]);
    return false;
  };

  // Main answers a failed setup with armed:false and no fs:changed event.
  const autoTimers: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (new Error().stack?.includes("scheduleAutoRefresh")) autoTimers.push(ms ?? 0);
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;

  // "Settled" means neither a listing nor an arm attempt has moved for a quiet
  // window; a fixed sleep can end before a slow retry lands.
  const settle = async (): Promise<{ listings: number; watches: number }> => {
    const quietWindowMs = 750;
    const deadline = Date.now() + 5000;
    const snapshot = (): string => `${listings.length}:${watches.length}`;
    let last = snapshot();
    let unchangedSince = Date.now();
    while (Date.now() < deadline) {
      await wait(25);
      const current = snapshot();
      if (current === last) {
        if (Date.now() - unchangedSince >= quietWindowMs) break;
        continue;
      }
      last = current;
      unchangedSince = Date.now();
    }
    return { listings: listings.length, watches: watches.length };
  };

  const watchPaths = (): Array<string | null> => watches.map(([, watched]) => watched);
  try {
    setBackend("left", { kind: "local" });
    await navigate("left", "/tmp/q");
    await settle();
    expect(listings).toEqual(["/tmp/q"]);
    expect(watches).toEqual([["left", "/tmp/q"]]);
    expect(autoTimers).toEqual([]);

    // A manual refresh is an independent listing, so it retries the arm
    // exactly once: one attempt on open, one after the refresh.
    refresh("left");
    const afterRefresh = await settle();
    expect(listings).toEqual(["/tmp/q", "/tmp/q"]);
    expect(watches).toEqual([
      ["left", "/tmp/q"],
      ["left", "/tmp/q"],
    ]);
    expect(watchPaths().every((watched) => watched === "/tmp/q")).toBe(true);
    expect(autoTimers).toEqual([]);

    // An unrelated state change is not a new listing: it must not retry an arm
    // that already failed, and it must not produce another listing.
    setRenaming("left", "a.txt");
    setRenaming("left", null);
    const afterNoise = await settle();
    expect(afterNoise).toEqual(afterRefresh);
    expect(watchPaths().every((watched) => watched === "/tmp/q")).toBe(true);
    expect(listings).toHaveLength(2);
    expect(autoTimers).toEqual([]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
}, 15000);

test("a slow burst never runs two quiet listings at once and leaves one trailing refresh", async () => {
  let entries = [entry("a.txt")];
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  const { listings } = installWindow(async (path) => {
    calls++;
    active++;
    maxActive = Math.max(maxActive, active);
    const snapshot = [...entries];
    await wait(500);
    active--;
    return { path, entries: snapshot, availBytes: null };
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;
  calls = 0;

  const burst = (async () => {
    for (let i = 0; i < 16; i++) {
      entries = [...entries, entry(`b${String(i).padStart(2, "0")}.txt`)];
      requestAutoRefresh("left");
      await wait(150);
    }
  })();
  const until = Date.now() + 2000;
  while (Date.now() < until && getState().panes.left.entries.length <= 1) await wait(50);
  expect(getState().panes.left.entries.length).toBeGreaterThan(1);
  await burst;
  await wait(1600);

  expect(maxActive).toBe(1);
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(entries.map((e) => e.name));
  const settled = calls;
  await wait(800);
  expect(calls).toBe(settled);
}, 15000);

test("a rename left open retries at no faster than 250 ms", async () => {
  installWindow(async (path) => ({ path, entries: [], availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");

  const delays: number[] = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    if (new Error().stack?.includes("scheduleAutoRefresh")) delays.push(ms ?? 0);
    return realSetTimeout(fn, ms);
  }) as typeof setTimeout;
  try {
    setRenaming("left", "a.txt");
    requestAutoRefresh("left");
    await wait(1600);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    setRenaming("left", null);
  }
  await wait(400);

  expect(delays.length).toBeGreaterThanOrEqual(3);
  expect(delays.filter((ms) => ms < 250)).toEqual([]);
});

test("a quiet refresh keeps a large selection", async () => {
  const all = Array.from({ length: 10000 }, (_, i) => entry(`f-${i}.txt`));
  let entries = all;
  installWindow(async (path) => ({ path, entries, availBytes: null }));
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  selectAll("left", all);

  entries = [...all, entry("new.txt")];
  await navigate("left", "/tmp/q", "none", undefined, { quiet: true });
  expect(getState().panes.left.entries).toHaveLength(10001);
  expect(getState().panes.left.selected.size).toBe(10000);
  expect(getState().panes.left.selected.has("f-9999.txt")).toBe(true);
  expect(getState().panes.left.selected.has("new.txt")).toBe(false);
});

test("auto refresh defers while a user navigation is loading", async () => {
  let resolveSecond!: (listing: DirListing) => void;
  const pending = new Promise<DirListing>((resolve) => {
    resolveSecond = resolve;
  });
  let calls = 0;
  const { listings } = installWindow((path) => {
    calls++;
    if (calls === 2) return pending;
    return Promise.resolve({ path, entries: [entry("a.txt")], availBytes: null });
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  listings.length = 0;

  const navigation = navigate("left", "/tmp/q");
  expect(getState().panes.left.loading).toBe(true);
  listings.length = 0;
  requestAutoRefresh("left");
  await wait(400);
  expect(listings).toEqual([]);

  resolveSecond({ path: "/tmp/q", entries: [entry("a.txt")], availBytes: null });
  expect(await navigation).toBe(true);
  await wait(500);
  expect(listings).toEqual(["/tmp/q"]);
});

test("a hung quiet listing does not block refreshes after a user navigation", async () => {
  let hangNext = false;
  let calls = 0;
  installWindow((path) => {
    calls++;
    if (hangNext) {
      hangNext = false;
      return new Promise<DirListing>(() => {});
    }
    return Promise.resolve({ path, entries: [entry("a.txt")], availBytes: null });
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  hangNext = true;
  requestAutoRefresh("left");
  await wait(400); // the quiet listing started and never settles
  expect(calls).toBe(2);

  // A user navigation resets the stuck scheduler and lists normally.
  expect(await navigate("left", "/tmp/q")).toBe(true);
  calls = 0;
  requestAutoRefresh("left");
  await wait(500);
  expect(calls).toBe(1);
});

test("a stale quiet listing cannot clear the in-flight guard of a newer run", async () => {
  let calls = 0;
  let releaseOld!: (listing: DirListing) => void;
  let releaseNew!: (listing: DirListing) => void;
  const oldListing = new Promise<DirListing>((resolve) => {
    releaseOld = resolve;
  });
  const newListing = new Promise<DirListing>((resolve) => {
    releaseNew = resolve;
  });
  installWindow((path) => {
    calls++;
    if (calls === 2) return oldListing; // the first quiet listing hangs
    if (calls === 4) return newListing; // so does the next one after the reset
    return Promise.resolve({ path, entries: [entry("a.txt"), entry("b.txt")], availBytes: null });
  });
  setBackend("left", { kind: "local" });
  expect(await navigate("left", "/tmp/q")).toBe(true); // 1

  requestAutoRefresh("left");
  const firstStart = Date.now() + 2000;
  while (calls < 2 && Date.now() < firstStart) await wait(10);
  expect(calls).toBe(2);

  // The user navigates: its reset gives the pane a fresh epoch and in-flight flag.
  expect(await navigate("left", "/tmp/q")).toBe(true); // 3
  requestAutoRefresh("left");
  const secondStart = Date.now() + 2000;
  while (calls < 4 && Date.now() < secondStart) await wait(10);
  expect(calls).toBe(4);

  // The superseded listing settles late. It must not clear the newer run.
  releaseOld({ path: "/tmp/q", entries: [entry("a.txt")], availBytes: null });
  await wait(50);
  requestAutoRefresh("left");
  await wait(400);
  expect(calls).toBe(4);

  // Once the newer listing settles, the request made during it runs once.
  releaseNew({ path: "/tmp/q", entries: [entry("a.txt"), entry("b.txt")], availBytes: null });
  const followUp = Date.now() + 2000;
  while (calls < 5 && Date.now() < followUp) await wait(25);
  expect(calls).toBe(5);
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);
});

test("a request during a quiet listing gets one follow-up refresh", async () => {
  let entries = [entry("a.txt")];
  let inFlight = false;
  let calls = 0;
  installWindow(async (path) => {
    calls++;
    inFlight = true;
    const snapshot = [...entries];
    await wait(400);
    inFlight = false;
    return { path, entries: snapshot, availBytes: null };
  });
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/q");
  calls = 0;
  inFlight = false;

  requestAutoRefresh("left");
  while (!inFlight) await wait(10); // the first quiet listing is now in flight
  entries = [entry("a.txt"), entry("new.txt")];
  requestAutoRefresh("left");

  const end = Date.now() + 2500;
  while (Date.now() < end && !getState().panes.left.entries.some((e) => e.name === "new.txt")) await wait(50);
  expect(getState().panes.left.entries.map((e) => e.name)).toEqual(["a.txt", "new.txt"]);
  expect(calls).toBe(2);
});

// --- Bookmark navigation: stale results (folder bookmarks, Step 2) ---------

const bookmarkFavorite: Favorite = {
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  name: "Files",
  protocol: "sftp",
  host: "files.example.test",
  port: 22,
  username: "crane",
  authMethod: "password",
  secretStored: true,
  colorLabel: "none",
  sortOrder: 0,
  createdAt: 0,
};

function bookmarkAt(path: string): Bookmark {
  return {
    id: crypto.randomUUID(),
    label: path,
    location: "remote",
    path,
    favoriteId: bookmarkFavorite.id,
    endpoint: connectionIdentityFromFavorite(bookmarkFavorite),
    status: "available",
    sortOrder: 0,
    createdAt: 0,
  };
}

/** A remote window whose listings resolve when the test says so. */
function installGatedRemote(): {
  release: (path: string, outcome?: Error) => void;
  disconnects: string[];
  connects: number;
} {
  const gates = new Map<string, { resolve: (l: DirListing) => void; reject: (e: Error) => void }>();
  const handle = {
    disconnects: [] as string[],
    connects: 0,
    release: (path: string, outcome?: Error) => {
      const gate = gates.get(path);
      if (!gate) throw new Error(`no listing pending for ${path}`);
      gates.delete(path);
      if (outcome) gate.reject(outcome);
      else gate.resolve({ path, entries: [], availBytes: null });
    },
  };
  globalThis.window = {
    crane: {
      sftp: {
        list: (_sessionId: string, path: string) =>
          new Promise<DirListing>((resolve, reject) => gates.set(path, { resolve, reject })),
        disconnect: async (sessionId: string) => {
          handle.disconnects.push(sessionId);
        },
        cancelConnect: async () => {},
      },
      favorites: {
        connect: async () => {
          handle.connects++;
          return { sessionId: `new-${handle.connects}`, initialPath: "/home/crane", favorite: bookmarkFavorite };
        },
        list: async () => [bookmarkFavorite],
      },
      fs: { list: async (path: string) => ({ path, entries: [], availBytes: null }), homeDir: async () => "/Users/crane" },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return handle;
}

async function seedBookmarkSession(gated: ReturnType<typeof installGatedRemote>): Promise<void> {
  setFavorites([bookmarkFavorite]);
  setBackend("left", { kind: "local" });
  setBackend("right", {
    kind: "sftp",
    protocol: "sftp",
    sessionId: "live",
    host: bookmarkFavorite.host,
    username: bookmarkFavorite.username,
    favoriteId: bookmarkFavorite.id,
    identity: connectionIdentityFromFavorite(bookmarkFavorite),
    status: "connected",
  });
  const first = navigate("right", "/home/crane", "replace");
  gated.release("/home/crane");
  expect(await first).toBe(true);
}

function clearBookmarkState(): void {
  for (const toast of getState().toasts) dismissToast(toast.id);
  const attempt = getState().connecting;
  if (attempt) endConnection(attempt.id);
  setFavorites([]);
}

test("bookmark: a late listing cannot replace a newer bookmark open on the same session", async () => {
  const gated = installGatedRemote();
  await seedBookmarkSession(gated);

  const slow = openBookmark(bookmarkAt("/srv/slow"));
  const fast = openBookmark(bookmarkAt("/srv/fast"));
  gated.release("/srv/fast");
  expect(await fast).toBe(true);
  gated.release("/srv/slow");
  expect(await slow).toBe(false);

  const right = getState().panes.right;
  expect(right.cwd).toBe("/srv/fast");
  expect(right.history).toEqual(["/home/crane", "/srv/fast"]);
  expect(gated.connects).toBe(0);
  clearBookmarkState();
});

test("bookmark: a manual navigation made while the bookmark lists wins", async () => {
  const gated = installGatedRemote();
  await seedBookmarkSession(gated);

  const opening = openBookmark(bookmarkAt("/srv/bookmarked"));
  const manual = navigate("right", "/home/crane/manual");
  gated.release("/home/crane/manual");
  expect(await manual).toBe(true);
  gated.release("/srv/bookmarked");
  expect(await opening).toBe(false);
  expect(getState().panes.right.cwd).toBe("/home/crane/manual");
  clearBookmarkState();
});

test("bookmark: a failed listing on a reused session keeps the listing and reports the path", async () => {
  const gated = installGatedRemote();
  await seedBookmarkSession(gated);

  const opening = openBookmark(bookmarkAt("/srv/missing"));
  gated.release("/srv/missing", new Error("No such file"));
  expect(await opening).toBe(false);
  const right = getState().panes.right;
  expect(right.cwd).toBe("/home/crane");
  expect(right.history).toEqual(["/home/crane"]);
  expect(right.error).toEqual({ path: "/srv/missing", message: "No such file" });
  clearBookmarkState();
});

test("bookmark: a connection cancelled while its first listing loads leaves the previous pane", async () => {
  const gated = installGatedRemote();
  setFavorites([bookmarkFavorite]);
  setBackend("left", { kind: "local" });
  const seeded = navigate("left", "/Users/crane/work", "replace");
  expect(await seeded).toBe(true);
  const left = getState().panes.left;

  const opening = openBookmark(bookmarkAt("/srv/project"));
  while (getState().connecting && gated.connects === 0) await wait(5);
  await wait(5);
  cancelConnection();
  gated.release("/srv/project");
  expect(await opening).toBe(false);

  expect(getState().panes.right.backend.kind).toBe("none");
  expect(getState().panes.left).toBe(left);
  expect(gated.disconnects).toEqual(["new-1"]);
  expect(getState().toasts.filter((t) => t.kind === "error")).toEqual([]);
  clearBookmarkState();
});
