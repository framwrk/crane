import type { DirListing, Entry } from "../src/shared/fs/fs.types";
import type { PaneBackend, PaneBrowsing, PaneId, PaneState } from "../src/renderer/src/store/pane-browsing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createPaneBrowsing, initialPane } from "../src/renderer/src/store/pane-browsing";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import { consumeTerminalHandoff } from "../src/renderer/src/lib/terminal-handoff.utils";

// These tests drive Pane browsing through its own interface, with a fake host,
// a fake preload bridge and a hand-cranked clock, so timing is exact.

const real = {
  window: globalThis.window,
  document: globalThis.document,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  now: Date.now,
};

let now = 0;
let timerSeq = 0;
const timers = new Map<number, { at: number; fn: () => void }>();

beforeEach(() => {
  now = 1_000_000;
  timers.clear();
  Date.now = () => now;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    timers.set(++timerSeq, { at: now + ms, fn });
    return timerSeq;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => {
    timers.delete(id);
  }) as unknown as typeof clearTimeout;
});

afterEach(() => {
  globalThis.window = real.window;
  globalThis.document = real.document;
  globalThis.setTimeout = real.setTimeout;
  globalThis.clearTimeout = real.clearTimeout;
  Date.now = real.now;
});

/** Let resolved listings and their follow-up work finish; no clock time passes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Move the clock forward, running due timers in order. */
async function advance(ms: number): Promise<void> {
  const target = now + ms;
  for (;;) {
    const due = [...timers].filter(([, timer]) => timer.at <= target).sort(([, a], [, b]) => a.at - b.at)[0];
    if (!due) break;
    const [id, timer] = due;
    timers.delete(id);
    now = timer.at;
    timer.fn();
    await settle();
  }
  now = target;
  await settle();
}

function entry(name: string): Entry {
  return { name, path: `/tmp/${name}`, kind: "file", size: 1, mtimeMs: 1, mode: 0o644, hidden: false };
}

function listingOf(path: string, ...names: string[]): DirListing {
  return { path, entries: names.map(entry), availBytes: null };
}

function deferred(): { promise: Promise<DirListing>; resolve: (l: DirListing) => void; reject: (e: Error) => void } {
  let resolve!: (listing: DirListing) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<DirListing>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const server: Extract<PaneBackend, { kind: "sftp" }> = {
  kind: "sftp",
  protocol: "sftp",
  sessionId: "s1",
  host: "files.example.test",
  username: "crane",
  identity: { protocol: "sftp", host: "files.example.test", port: 22, username: "crane" },
  status: "connected",
};

interface Harness {
  browsing: PaneBrowsing;
  pane: (id: PaneId) => PaneState;
  active: () => PaneId;
  /** Updates published to the host so far. */
  updates: () => number;
  /** Folders listed, in order. */
  listed: string[];
  watched: Array<[PaneId, string | null]>;
  /** Answers every listing; replace it to delay or fail one. */
  answer: { list: (path: string) => Promise<DirListing>; watch: (path: string | null) => boolean };
  page: { hidden: boolean };
  fire: { focus: () => void; visibility: () => void; changed: (event: { path: string; closed?: boolean }) => void };
}

function setup(preferences: Partial<typeof DEFAULT_PREFERENCES> = {}): Harness {
  let panes: Record<PaneId, PaneState> = { left: initialPane({ kind: "local" }), right: initialPane({ kind: "none" }) };
  let active: PaneId = "left";
  let updates = 0;
  const listed: string[] = [];
  const watched: Harness["watched"] = [];
  const answer: Harness["answer"] = { list: async (path) => listingOf(path), watch: () => true };
  const page = { hidden: false };
  const fire = { focus: () => {}, visibility: () => {}, changed: () => {} } as Harness["fire"];
  const list = (path: string): Promise<DirListing> => {
    listed.push(path);
    return answer.list(path);
  };

  globalThis.window = {
    crane: {
      fs: {
        list,
        watch: async (id: PaneId, path: string | null) => {
          watched.push([id, path]);
          return answer.watch(path);
        },
        onChanged: (callback: Harness["fire"]["changed"]) => {
          fire.changed = callback;
          return () => {};
        },
      },
      sftp: { list: (_sessionId: string, path: string) => list(path) },
      folderSize: { invalidate: async () => {} },
    },
    addEventListener: (_type: string, callback: () => void) => {
      fire.focus = callback;
    },
  } as unknown as Window & typeof globalThis;
  globalThis.document = {
    get hidden(): boolean {
      return page.hidden;
    },
    addEventListener: (_type: string, callback: () => void) => {
      fire.visibility = callback;
    },
  } as unknown as Document;

  const browsing = createPaneBrowsing({
    panes: () => panes,
    publish: (next, nextActive) => {
      panes = next;
      active = nextActive ?? active;
      updates++;
      browsing.syncWatches();
    },
    preferences: () => ({ ...DEFAULT_PREFERENCES, ...preferences }),
  });
  browsing.initLiveRefresh();
  return {
    browsing,
    pane: (id) => panes[id],
    active: () => active,
    updates: () => updates,
    listed,
    watched,
    answer,
    page,
    fire,
  };
}

// --- Refresh timing ---------------------------------------------------------

test("a refresh runs 250 ms after the last request", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  browsing.requestAutoRefresh("left");
  await advance(200);
  browsing.requestAutoRefresh("left");
  await advance(249);
  expect(listed).toEqual([]);
  await advance(1);
  expect(listed).toEqual(["/tmp/a"]);
  await advance(5000);
  expect(listed).toEqual(["/tmp/a"]);
});

test("a steady burst refreshes 1 s after its first request", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  for (let i = 0; i < 5; i++) {
    browsing.requestAutoRefresh("left");
    if (i < 4) await advance(200);
  }
  await advance(199);
  expect(listed).toEqual([]);
  await advance(1);
  expect(listed).toEqual(["/tmp/a"]);
});

test("a minimum interval spaces refreshes from the previous one", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  browsing.requestAutoRefresh("left", { minIntervalMs: 2000 });
  await advance(250);
  expect(listed).toHaveLength(1);
  browsing.requestAutoRefresh("left", { minIntervalMs: 2000 });
  await advance(1999);
  expect(listed).toHaveLength(1);
  await advance(1);
  expect(listed).toHaveLength(2);
});

test("window focus refreshes a server listing only once it is 5 s old", async () => {
  const { browsing, fire, listed } = setup();
  browsing.setBackend("right", server);
  await browsing.navigate("left", "/tmp/local");
  await browsing.navigate("right", "/srv");
  listed.length = 0;

  await advance(4999);
  fire.focus();
  await advance(0);
  expect(timers.size).toBe(0);
  await advance(1);
  fire.focus();
  await advance(250);
  expect(listed).toEqual(["/srv"]);
});

test("a hidden window holds the refresh until it is visible", async () => {
  const { browsing, fire, listed, page } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  page.hidden = true;
  browsing.requestAutoRefresh("left");
  await advance(5000);
  expect(listed).toEqual([]);
  page.hidden = false;
  fire.visibility();
  await advance(250);
  expect(listed).toEqual(["/tmp/a"]);
});

test("the Terminal holds the refresh until Files is shown", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  browsing.setPaneTerminal("left", { view: "terminal" });
  browsing.requestAutoRefresh("left");
  await advance(5000);
  expect(listed).toEqual([]);
  browsing.setPaneTerminal("left", { view: "files" });
  await advance(250);
  expect(listed).toEqual(["/tmp/a"]);
});

test("a rename holds the refresh, checked again every 250 ms", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  listed.length = 0;

  browsing.setRenaming("left", "a.txt");
  browsing.requestAutoRefresh("left");
  await advance(2000);
  expect(listed).toEqual([]);
  browsing.setRenaming("left", null);
  await advance(250);
  expect(listed).toEqual(["/tmp/a"]);
});

test("a quiet refresh keeps the selection and hides loading and errors", async () => {
  const { answer, browsing, pane, updates } = setup();
  answer.list = async (path) => listingOf(path, "a.txt", "b.txt");
  await browsing.navigate("left", "/tmp/a");
  browsing.selectNames("left", ["a.txt", "b.txt"]);
  const before = pane("left");
  const updatesBefore = updates();

  // Same rows: nothing to publish.
  browsing.requestAutoRefresh("left");
  await advance(250);
  expect(updates()).toBe(updatesBefore);

  const slow = deferred();
  answer.list = () => slow.promise;
  browsing.requestAutoRefresh("left");
  await advance(250);
  expect(pane("left").loading).toBe(false);
  slow.reject(new Error("gone"));
  await settle();
  expect(pane("left")).toBe(before);

  answer.list = async (path) => listingOf(path, "b.txt", "c.txt");
  browsing.requestAutoRefresh("left");
  await advance(250);
  expect(pane("left").entries.map((e) => e.name)).toEqual(["b.txt", "c.txt"]);
  expect([...pane("left").selected]).toEqual(["b.txt"]);
  // One update for the one change.
  expect(updates()).toBe(updatesBefore + 1);
});

// --- Stale listings ---------------------------------------------------------

test("only the latest navigation lands, whichever finishes last", async () => {
  const { answer, browsing, pane } = setup();
  const slow = deferred();
  answer.list = (path) => (path === "/tmp/slow" ? slow.promise : Promise.resolve(listingOf(path)));
  const stale = browsing.navigate("left", "/tmp/slow");
  expect(await browsing.navigate("left", "/tmp/fast")).toBe(true);

  slow.resolve(listingOf("/tmp/slow"));
  expect(await stale).toBe(false);
  expect(pane("left").cwd).toBe("/tmp/fast");
  expect(pane("left").history).toEqual(["/tmp/fast"]);
});

test("a listing or failure from the old backend never reaches the new one", async () => {
  const { answer, browsing, pane } = setup();
  for (const fail of [false, true]) {
    browsing.setBackend("right", server);
    const slow = deferred();
    answer.list = () => slow.promise;
    const stale = browsing.navigate("right", "/srv/old");
    browsing.setBackend("right", { ...server, sessionId: "s2" }, listingOf("/srv/new", "n.txt"));
    const replaced = pane("right");

    if (fail) slow.reject(new Error("closed"));
    else slow.resolve(listingOf("/srv/old"));
    expect(await stale).toBe(false);
    expect(pane("right")).toBe(replaced);
    expect(replaced).toMatchObject({ cwd: "/srv/new", history: ["/srv/new"], historyIndex: 0, loading: false });
  }
});

test("replacing a backend cancels its scheduled refresh", async () => {
  const { browsing, listed } = setup();
  await browsing.navigate("left", "/tmp/a");
  browsing.requestAutoRefresh("left");
  browsing.setBackend("left", { kind: "local" }, listingOf("/tmp/b"));
  listed.length = 0;
  await advance(5000);
  expect(listed).toEqual([]);
});

test("Back and Forward to a vanished folder keep the index armed", async () => {
  const { answer, browsing, pane } = setup();
  await browsing.navigate("left", "/tmp/a");
  await browsing.navigate("left", "/tmp/b");
  answer.list = async () => {
    throw new Error("gone");
  };
  browsing.goBack("left");
  await settle();
  expect(pane("left")).toMatchObject({ cwd: "/tmp/b", historyIndex: 1, error: { path: "/tmp/a", message: "gone" } });

  answer.list = async (path) => listingOf(path);
  browsing.goBack("left");
  await settle();
  expect(pane("left")).toMatchObject({ cwd: "/tmp/a", historyIndex: 0, error: null });

  answer.list = async () => {
    throw new Error("gone");
  };
  browsing.goForward("left");
  await settle();
  expect(pane("left")).toMatchObject({ cwd: "/tmp/a", historyIndex: 0, error: { path: "/tmp/b", message: "gone" } });
});

// --- Moving a pane between slots --------------------------------------------

test("a moved pane keeps its state, in one update, and empties its old slot", async () => {
  const { active, answer, browsing, pane, updates } = setup({ defaultSortKey: "size", defaultSortDir: "desc" });
  answer.list = async (path) => listingOf(path, "a.txt");
  browsing.setBackend("right", { kind: "local" });
  await browsing.navigate("left", "/tmp/old");
  await browsing.navigate("right", "/tmp/a");
  await browsing.navigate("right", "/tmp/b");
  browsing.setSort("right", "mtime");
  browsing.selectOnly("right", "a.txt");
  browsing.setRenaming("right", "a.txt");
  browsing.setPaneTerminal("right", { view: "terminal", terminalId: "moved-shell" });
  const source = pane("right");
  const updatesBefore = updates();

  browsing.movePane("right", "left");

  expect(updates()).toBe(updatesBefore + 1);
  expect(pane("left")).toEqual({ ...source, renaming: null });
  expect(pane("right")).toEqual(initialPane({ kind: "none" }, { sortKey: "size", sortDir: "desc" }));
  expect(active()).toBe("left");
  expect(consumeTerminalHandoff("moved-shell")).toBe(true);
});

test("late listings from before a move land in neither slot, and the pending one resumes", async () => {
  const { answer, browsing, pane } = setup();
  browsing.setBackend("right", { kind: "local" });
  await browsing.navigate("right", "/tmp/a");
  await browsing.navigate("right", "/tmp/b");
  const oldLeft = deferred();
  const oldRight = deferred();
  answer.list = (path) => (path === "/tmp/left" ? oldLeft.promise : oldRight.promise);
  const staleLeft = browsing.navigate("left", "/tmp/left");
  // A Back in flight must resume as a Back, not as a new history entry.
  browsing.goBack("right");
  answer.list = async (path) => listingOf(path, "resumed.txt");

  browsing.movePane("right", "left");
  await settle();
  const resumed = pane("left");
  expect(resumed).toMatchObject({ cwd: "/tmp/a", history: ["/tmp/a", "/tmp/b"], historyIndex: 0, loading: false });
  const emptied = pane("right");

  oldLeft.resolve(listingOf("/tmp/left"));
  oldRight.resolve(listingOf("/tmp/a", "late.txt"));
  expect(await staleLeft).toBe(false);
  await settle();
  expect(pane("left")).toBe(resumed);
  expect(pane("right")).toBe(emptied);
});

test("a quiet listing still running at a move cannot block the moved pane's refreshes", async () => {
  const { answer, browsing, listed } = setup();
  browsing.setBackend("right", { kind: "local" });
  await browsing.navigate("right", "/tmp/a");
  answer.list = () => new Promise(() => {});
  browsing.requestAutoRefresh("right");
  await advance(250);
  answer.list = async (path) => listingOf(path);

  browsing.movePane("right", "left");
  listed.length = 0;
  browsing.requestAutoRefresh("left");
  await advance(250);
  expect(listed).toEqual(["/tmp/a"]);
});

test("a moved server pane keeps the age of its listing", async () => {
  const { browsing, fire, listed } = setup();
  browsing.setBackend("right", server);
  await browsing.navigate("left", "/tmp/old");
  await advance(4000);
  await browsing.navigate("right", "/srv");
  await advance(2000);
  browsing.movePane("right", "left");
  listed.length = 0;

  // 6 s since the replaced pane was listed, 2 s since the moved one was.
  fire.focus();
  await advance(250);
  expect(listed).toEqual([]);
  await advance(2750);
  fire.focus();
  await advance(250);
  expect(listed).toEqual(["/srv"]);
});

// --- Folder watching --------------------------------------------------------

test("a failed watch is retried only after a later listing", async () => {
  const { answer, browsing, watched } = setup();
  answer.watch = () => false;
  await browsing.navigate("left", "/tmp/a");
  await settle();
  expect(watched).toEqual([["left", "/tmp/a"]]);

  browsing.setRenaming("left", "a.txt");
  browsing.setRenaming("left", null);
  await settle();
  expect(watched).toHaveLength(1);

  // An identical quiet listing publishes nothing but still retries the watch.
  answer.watch = () => true;
  browsing.requestAutoRefresh("left");
  await advance(250);
  expect(watched).toEqual([
    ["left", "/tmp/a"],
    ["left", "/tmp/a"],
  ]);
  await browsing.navigate("left", "/tmp/a");
  expect(watched).toHaveLength(2);
});

test("a watcher main closed is armed again", async () => {
  const { browsing, fire, watched } = setup();
  await browsing.navigate("left", "/tmp/a");
  await settle();
  watched.length = 0;

  fire.changed({ path: "/tmp/a" });
  await advance(250);
  expect(watched).toEqual([]);
  fire.changed({ path: "/tmp/a", closed: true });
  await advance(250);
  expect(watched).toEqual([["left", "/tmp/a"]]);
});

test("a move points each slot's watcher at what the slot now shows", async () => {
  const { browsing, watched } = setup();
  browsing.setBackend("right", { kind: "local" });
  await browsing.navigate("left", "/tmp/left");
  await browsing.navigate("right", "/tmp/right");
  await settle();
  watched.length = 0;

  browsing.movePane("right", "left");
  await settle();
  expect(watched).toEqual([
    ["left", "/tmp/right"],
    ["right", null],
  ]);
});
