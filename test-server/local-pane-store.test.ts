import { afterEach, expect, test } from "bun:test";
import { applyPreferences, getPreferences } from "../src/renderer/src/store/preferences.store";
import {
  beginConnection,
  closeLocalPane,
  closeQuickConnect,
  dismissToast,
  endConnection,
  getState,
  navigate,
  openQuickConnect,
  selectAll,
  setActive,
  setBackend,
  setPaneTerminal,
  setReplacePanePrompt,
  setSort,
} from "../src/renderer/src/store/pane.store";
import {
  cancelReplacePane,
  confirmReplacePane,
  openNewLocalPane,
  openSidebarLocation,
} from "../src/renderer/src/store/local-pane.store";
import { disconnectPane, rememberLeftLocalPane } from "../src/renderer/src/store/sftp.store";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import type { DirListing } from "../src/shared/fs/fs.types";

const originalWindow = globalThis.window;
let attemptId: string | null = null;

afterEach(async () => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (attemptId) endConnection(attemptId);
  attemptId = null;
  setReplacePanePrompt(null);
  closeQuickConnect();
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "none" });
  setActive("left");
  // The store is shared by every file in this bun process; leave its
  // preferences as found even when a test failed before its own reset.
  applyPreferences({ ...DEFAULT_PREFERENCES });
  globalThis.window = originalWindow;
});

interface Mock {
  listings: string[];
  disconnects: string[];
  homeCalls: number;
  resolveList: ((path: string) => void) | null;
}

function installWindow(list?: (path: string) => Promise<DirListing>): Mock {
  const mock: Mock = { listings: [], disconnects: [], homeCalls: 0, resolveList: null };
  globalThis.window = {
    crane: {
      fs: {
        homeDir: async () => {
          mock.homeCalls++;
          return "/Users/crane";
        },
        list: (path: string) => {
          mock.listings.push(path);
          return list ? list(path) : Promise.resolve({ path, entries: [], availBytes: null });
        },
      },
      sftp: {
        disconnect: async (sessionId: string) => {
          mock.disconnects.push(sessionId);
        },
        list: (_sessionId: string, path: string) => Promise.resolve({ path, entries: [], availBytes: null }),
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return mock;
}

const remote = (sessionId = "s1"): ReturnType<typeof getState>["panes"]["right"]["backend"] => ({
  kind: "sftp",
  protocol: "sftp",
  sessionId,
  host: "files.example.test",
  username: "crane",
  identity: { protocol: "sftp", host: "files.example.test", port: 22, username: "crane" },
  status: "connected",
});

/** Let queued listings and their .then chains settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

test("U4: at launch, Open New Local Pane fills the right slot at Home and makes it active", async () => {
  const mock = installWindow();
  setBackend("left", { kind: "local" });
  await navigate("left", "/Users/crane/Documents");

  await openNewLocalPane();

  expect(getState().panes.right.backend).toEqual({ kind: "local" });
  expect(getState().active).toBe("right");
  expect(mock.homeCalls).toBe(1);
  expect(mock.listings).toContain("/Users/crane");
});

test("U5: local plus server asks once, Cancel changes nothing, Disconnect replaces the server", async () => {
  const mock = installWindow();
  setBackend("left", { kind: "local" });
  setBackend("right", remote("server-1"));
  await navigate("left", "/tmp/left");

  await openNewLocalPane();
  expect(getState().replacePanePrompt).toMatchObject({
    paneId: "right",
    sessionId: "server-1",
    server: "files.example.test",
    source: "new",
  });
  expect(getState().panes.right.backend).toEqual(remote("server-1"));

  cancelReplacePane();
  expect(getState().replacePanePrompt).toBeNull();
  expect(mock.disconnects).toEqual([]);
  expect(getState().panes.right.backend).toEqual(remote("server-1"));

  await openNewLocalPane();
  await confirmReplacePane();
  expect(mock.disconnects).toEqual(["server-1"]);
  expect(getState().panes.right.backend).toEqual({ kind: "local" });
  expect(getState().active).toBe("right");
  expect(getState().replacePanePrompt).toBeNull();
});

test("U6: a stale confirm never disconnects the session that replaced it", async () => {
  const mock = installWindow();
  setBackend("left", { kind: "local" });
  setBackend("right", remote("server-1"));
  await openNewLocalPane();
  expect(getState().replacePanePrompt?.sessionId).toBe("server-1");

  // A different server took the right pane while the dialog was open.
  setBackend("right", remote("server-2"));
  await confirmReplacePane();

  expect(mock.disconnects).toEqual([]);
  expect(getState().replacePanePrompt?.sessionId).toBe("server-2");
  expect(getState().panes.right.backend).toEqual(remote("server-2"));
});

test("U7: sidebar clicks wait while connecting, and go to the active pane with two Local panes", async () => {
  const mock = installWindow();
  setBackend("left", remote("left-server"));
  setBackend("right", { kind: "none" });
  attemptId = beginConnection({ paneId: "right", label: "files", host: "files", protocol: "sftp" });

  await openSidebarLocation("/tmp/from-sidebar", "Documents");
  expect(getState().panes.right.backend).toEqual({ kind: "none" });
  expect(getState().panes.left.backend).toMatchObject({ kind: "sftp" });
  expect(getState().toasts.at(-1)?.message).toContain("wait for it to finish");
  expect(mock.listings).not.toContain("/tmp/from-sidebar");
  endConnection(attemptId!);
  attemptId = null;

  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/left");
  const before = getState().panes.left.cwd;
  await navigate("right", "/tmp/right");
  setActive("right");
  await openSidebarLocation("/tmp/right-target", "Downloads");
  expect(getState().active).toBe("right");
  expect(getState().panes.right.cwd).toBe("/tmp/right-target");
  expect(getState().panes.left.cwd).toBe(before);
  expect(mock.listings).toContain("/tmp/right-target");
});

test("U8: closing the left Local pane moves the right pane's state into the left slot", async () => {
  installWindow();
  // A changed Default Sort reaches the store through applyPreferences; the
  // emptied right slot must inherit it, not the built-in one.
  applyPreferences({ ...DEFAULT_PREFERENCES, defaultSortKey: "size", defaultSortDir: "desc" });
  expect(getPreferences().defaultSortKey).toBe("size");
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/old-left");
  await navigate("right", "/tmp/a");
  await navigate("right", "/tmp/b");
  selectAll("right", [{ name: "b.txt" } as never]);
  setSort("right", "size");
  setPaneTerminal("right", { terminalId: "term-1" });

  closeLocalPane("left");

  const state = getState();
  expect(state.panes.left.cwd).toBe("/tmp/b");
  expect(state.panes.left.history).toEqual(["/tmp/a", "/tmp/b"]);
  expect(state.panes.left.historyIndex).toBe(1);
  expect(state.panes.left.selected.has("b.txt")).toBe(true);
  expect(state.panes.left.sortKey).toBe("size");
  expect(state.panes.left.terminalId).toBe("term-1");
  expect(state.panes.right.backend).toEqual({ kind: "none" });
  expect(state.panes.right.sortKey).toBe("size");
  expect(state.panes.right.sortDir).toBe("desc");
  expect(state.active).toBe("left");
});

test("U8b: a late listing for the closed slot cannot overwrite the moved pane", async () => {
  let resolveOld!: (listing: DirListing) => void;
  installWindow((path) => {
    if (path === "/tmp/right-good") return Promise.resolve({ path, entries: [], availBytes: null });
    return new Promise((resolve) => {
      resolveOld = resolve;
    });
  });
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("right", "/tmp/right-good");
  const lateLeft = navigate("left", "/tmp/old-left");
  const { closeLocalPane } = await import("../src/renderer/src/store/pane.store");
  closeLocalPane("left");
  resolveOld({ path: "/tmp/old-left", entries: [], availBytes: null });
  expect(await lateLeft).toBe(false);
  expect(getState().panes.left.cwd).toBe("/tmp/right-good");
});

test("U8c: closing the right Local pane leaves the left state untouched", async () => {
  installWindow();
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/left");
  await navigate("right", "/tmp/right");
  const leftBefore = getState().panes.left;

  const { closeLocalPane } = await import("../src/renderer/src/store/pane.store");
  closeLocalPane("right");

  expect(getState().panes.left).toBe(leftBefore);
  expect(getState().panes.right.backend).toEqual({ kind: "none" });
  expect(getState().active).toBe("left");
});

test("U8d: closing the left pane while the right pane's first listing is pending resumes it", async () => {
  let resolveFirst!: (listing: DirListing) => void;
  let firstCalls = 0;
  installWindow((path) => {
    if (path === "/tmp/right-first" && firstCalls++ === 0) {
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    }
    return Promise.resolve({ path, entries: [], availBytes: null });
  });
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/left");
  const first = navigate("right", "/tmp/right-first");
  await flush();
  expect(getState().panes.right.loading).toBe(true);
  expect(getState().panes.right.cwd).toBe("");

  closeLocalPane("left");
  // The slot move resumes the pending target instead of refreshing a pane
  // that has no cwd yet.
  await flush();
  expect(getState().panes.left.cwd).toBe("/tmp/right-first");
  expect(getState().panes.left.loading).toBe(false);

  // The abandoned right listing lands after the move and changes nothing.
  resolveFirst({ path: "/tmp/right-first", entries: [], availBytes: null });
  expect(await first).toBe(false);
  await flush();
  expect(getState().panes.left.cwd).toBe("/tmp/right-first");
  expect(getState().panes.right.backend).toEqual({ kind: "none" });
});

test("U8e: closing the left pane mid-navigate keeps the right pane's requested folder", async () => {
  let resolveNav!: (listing: DirListing) => void;
  let navCalls = 0;
  installWindow((path) => {
    if (path === "/tmp/right-b" && navCalls++ === 0) {
      return new Promise((resolve) => {
        resolveNav = resolve;
      });
    }
    return Promise.resolve({ path, entries: [], availBytes: null });
  });
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/left");
  await navigate("right", "/tmp/right-a");
  const move = navigate("right", "/tmp/right-b");
  await flush();
  expect(getState().panes.right.cwd).toBe("/tmp/right-a");

  closeLocalPane("left");
  await flush();
  expect(getState().panes.left.cwd).toBe("/tmp/right-b");
  expect(getState().panes.left.history).toEqual(["/tmp/right-a", "/tmp/right-b"]);

  resolveNav({ path: "/tmp/right-b", entries: [], availBytes: null });
  expect(await move).toBe(false);
  await flush();
  expect(getState().panes.left.cwd).toBe("/tmp/right-b");
});

test("U8f: close-left re-arms the moved pane's watcher and releases the old slot", async () => {
  const watches: Array<[string, string | null]> = [];
  installWindow();
  (globalThis.window as unknown as { crane: { fs: { watch: unknown } } }).crane.fs.watch = async (
    id: string,
    path: string | null,
  ) => {
    watches.push([id, path]);
    return true;
  };
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  await navigate("left", "/tmp/left-watch");
  await navigate("right", "/tmp/right-watch");
  watches.length = 0;

  closeLocalPane("left");
  await flush();
  expect(watches).toEqual([
    ["left", "/tmp/right-watch"],
    ["right", null],
  ]);
});

test("U9: disconnecting a left server next to a Local right pane keeps it local (rule 8)", async () => {
  const mock = installWindow();
  setBackend("left", { kind: "local" });
  await navigate("left", "/tmp/left-local");
  rememberLeftLocalPane();
  setBackend("left", remote("left-server"));
  setBackend("right", { kind: "local" });
  await navigate("right", "/tmp/right-local");

  await disconnectPane("left");

  expect(mock.disconnects).toEqual(["left-server"]);
  expect(getState().panes.right.backend).toEqual({ kind: "local" });
  expect(getState().panes.right.cwd).toBe("/tmp/right-local");
  expect(getState().panes.left.backend).toEqual({ kind: "local" });
  expect(getState().panes.left.cwd).toBe("/tmp/left-local");
});

/** Replace the disconnect bridge with one that resolves when told. */
function installSlowDisconnect(): () => void {
  let release!: () => void;
  (globalThis.window as unknown as { crane: { sftp: { disconnect: unknown } } }).crane.sftp.disconnect = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  return () => release();
}

test("U10: a slow disconnect leaves a Connect dialog opened meanwhile open", async () => {
  installWindow();
  const release = installSlowDisconnect();
  setBackend("left", remote("left-server"));
  rememberLeftLocalPane();

  const closing = disconnectPane("left");
  await flush();
  // The user starts a new connection while the old session is still closing.
  openQuickConnect(null, "right");
  expect(getState().quickConnectOpen).toBe(true);

  release();
  await closing;
  await flush();
  expect(getState().quickConnectOpen).toBe(true);
  expect(getState().panes.left.backend).toEqual({ kind: "local" });
  expect(getState().panes.left.cwd).not.toBe("");
});

test("U10b: a disconnect still closes a Connect dialog that was already open", async () => {
  installWindow();
  setBackend("left", remote("left-server"));
  rememberLeftLocalPane();
  openQuickConnect(null, "left");
  expect(getState().quickConnectOpen).toBe(true);

  await disconnectPane("left");

  expect(getState().quickConnectOpen).toBe(false);
  expect(getState().panes.left.backend).toEqual({ kind: "local" });
});

test("U11: a reconnect during the disconnect re-asks instead of replacing the new server", async () => {
  installWindow();
  const release = installSlowDisconnect();
  setBackend("left", { kind: "local" });
  setBackend("right", remote("server-1"));
  await openNewLocalPane();
  expect(getState().replacePanePrompt?.sessionId).toBe("server-1");

  const confirming = confirmReplacePane();
  await flush();
  // The old session closes; meanwhile the pane reconnects to another server.
  setBackend("right", remote("server-2"));
  release();
  await confirming;

  expect(getState().panes.right.backend).toEqual(remote("server-2"));
  expect(getState().replacePanePrompt?.sessionId).toBe("server-2");
});

test("U12: a quiet refresh during the disconnect does not re-ask", async () => {
  installWindow();
  const release = installSlowDisconnect();
  setBackend("left", { kind: "local" });
  setBackend("right", remote("server-1"));
  await navigate("right", "/tmp/server-one", "replace");
  await openNewLocalPane();
  expect(getState().replacePanePrompt?.sessionId).toBe("server-1");

  const confirming = confirmReplacePane();
  await flush();
  // A live refresh bumps the listing generation but keeps the same session.
  await navigate("right", "/tmp/server-one", "none", undefined, { quiet: true });
  release();
  await confirming;

  expect(getState().replacePanePrompt).toBeNull();
  expect(getState().panes.right.backend).toEqual({ kind: "local" });
  expect(getState().panes.right.cwd).toBe("/Users/crane");
});
