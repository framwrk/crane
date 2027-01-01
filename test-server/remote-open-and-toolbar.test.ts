import type { DirListing, Entry } from "../src/shared/fs/fs.types";
import { afterEach, expect, test } from "bun:test";
import { dismissToast, getState, navigate, setBackend } from "../src/renderer/src/store/pane.store";
import { openEntry, showRowContextMenu } from "../src/renderer/src/store/ops.store";
import type { ContextMenuItem } from "../src/shared/ipc/ipc.types";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import { applyPreferences } from "../src/renderer/src/store/preferences.store";
import { platform } from "../src/shared/platform/platform.utils";
import { trashButtonLabel } from "../src/renderer/src/lib/toolbar.utils";

const originalWindow = globalThis.window;

const remoteBackend = {
  kind: "sftp" as const,
  protocol: "sftp" as const,
  sessionId: "sess-1",
  host: "example.com",
  username: "alice",
  identity: { protocol: "sftp" as const, host: "example.com", port: 22, username: "alice" },
  status: "connected" as const,
};

function makeEntry(name: string, kind: "file" | "dir"): Entry {
  return { name, path: `/srv/${name}`, kind, size: 12, mtimeMs: 1000, mode: 0o644, hidden: false };
}

function installWindow(entries: Entry[]): {
  edits: Array<{ sessionId: string; path: string }>;
  menus: ContextMenuItem[][];
  listed: string[];
} {
  const edits: Array<{ sessionId: string; path: string }> = [];
  const menus: ContextMenuItem[][] = [];
  const listed: string[] = [];
  globalThis.window = {
    crane: {
      sftp: {
        list: async (_sessionId: string, path: string): Promise<DirListing> => {
          listed.push(path);
          return { path, entries, availBytes: null };
        },
      },
      edit: {
        open: async (sessionId: string, path: string) => {
          edits.push({ sessionId, path });
          return "/tmp/edited";
        },
      },
      ui: {
        contextMenu: async (items: ContextMenuItem[]) => {
          menus.push(items);
          return null;
        },
      },
      folderSize: { invalidate: async () => {} },
    },
  } as unknown as Window & typeof globalThis;
  return { edits, menus, listed };
}

afterEach(() => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "local" });
  applyPreferences({ ...DEFAULT_PREFERENCES });
  globalThis.window = originalWindow;
});

test("openEntry opens a remote file through edit.open instead of showing a stale toast", async () => {
  const file = makeEntry("config.yaml", "file");
  const { edits } = installWindow([file]);
  setBackend("right", remoteBackend);
  await navigate("right", "/srv");

  openEntry("right", file);

  expect(edits).toEqual([{ sessionId: "sess-1", path: "/srv/config.yaml" }]);
  expect(getState().toasts.some((t) => t.message.includes("M6"))).toBe(false);
});

test("remote row context menu omits disabled Open for files and shows it for directories", async () => {
  const file = makeEntry("config.yaml", "file");
  const dir = makeEntry("sub", "dir");
  const { menus } = installWindow([file, dir]);
  setBackend("right", remoteBackend);
  await navigate("right", "/srv");

  await showRowContextMenu("right", file);
  const fileIds = menus[0].filter((i): i is { id: string; label: string; enabled?: boolean } => "id" in i).map((i) => i.id);
  expect(fileIds).not.toContain("open");
  expect(fileIds).toContain("edit");
  expect(fileIds).toContain("delete");

  await showRowContextMenu("right", dir);
  const dirItems = menus[1].filter((i): i is { id: string; label: string; enabled?: boolean } => "id" in i);
  expect(dirItems.find((i) => i.id === "open")?.enabled).toBe(true);
  expect(dirItems.some((i) => i.id === "edit")).toBe(false);
});

test("toolbar trash button label says Delete on remote panes and Move to Trash on local panes", () => {
  expect(trashButtonLabel(remoteBackend)).toBe("Delete");
  expect(trashButtonLabel({ kind: "local" })).toBe(platform.moveToTrash);
  expect(trashButtonLabel({ kind: "none" })).toBe(platform.moveToTrash);
});
