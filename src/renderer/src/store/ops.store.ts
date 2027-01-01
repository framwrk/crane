import {
  type PaneId,
  getState,
  isUsable,
  navigate,
  otherPane,
  pathLib,
  pushToast,
  refresh,
  selectNames,
  setConfirmDelete,
  setRenaming,
} from "./pane.store";
import { isDirLike, visibleEntries } from "@/lib/entry.utils";
import { localPath, remotePath } from "@shared/path/path.utils";
import type { ContextMenuItem } from "@shared/ipc/ipc.types";
import type { EndpointRef } from "@shared/transfer/transfer.types";
import type { Entry } from "@shared/fs/fs.types";
import { compareFoldersMenuItem } from "../lib/comparison-review.utils";
import { enqueuePaneCopy } from "./transfer.store";
import { getPreferences } from "./preferences.store";
import { platform } from "@shared/platform/platform.utils";
import { requestBookmarkPane } from "./bookmark.store";
import { requestComparePane } from "./comparison.store";

interface Clipboard {
  endpoint: EndpointRef;
  base: string;
  names: string[];
}

let clipboard: Clipboard | null = null;

type UndoEntry =
  { type: "rename"; from: string; to: string; pane: PaneId } | { type: "move"; paths: string[]; backTo: string; pane: PaneId };

const undoStack: UndoEntry[] = [];
const UNDO_LIMIT = 50;

function pushUndo(entry: UndoEntry): void {
  undoStack.push(entry);
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
}

function refreshBoth(): void {
  refresh("left");
  refresh("right");
}

function selectedEntries(id: PaneId): Entry[] {
  const pane = getState().panes[id];
  const { showHidden, foldersFirst } = getPreferences();
  const visible = visibleEntries(pane.entries, pane.sortKey, pane.sortDir, showHidden, foldersFirst);
  return visible.filter((e) => pane.selected.has(e.name));
}

function fail(err: unknown): void {
  pushToast((err as Error).message);
}

function requireUsable(id: PaneId): boolean {
  if (isUsable(getState().panes[id])) return true;
  pushToast("Folder is loading or unavailable", "info");
  return false;
}

function requireLocal(...ids: PaneId[]): boolean {
  for (const id of ids) {
    if (getState().panes[id].backend.kind !== "local") {
      pushToast("Not available for remote folders yet", "info");
      return false;
    }
  }
  return true;
}

export function beginRename(id: PaneId): void {
  if (!requireUsable(id)) return;
  const entries = selectedEntries(id);
  if (entries.length !== 1) return;
  setRenaming(id, entries[0].name);
}

export async function commitRename(id: PaneId, oldName: string, newName: string): Promise<void> {
  setRenaming(id, null);
  const trimmed = newName.trim();
  if (!trimmed || trimmed === oldName) return;
  if (trimmed.includes("/")) {
    pushToast("Names can’t contain “/”");
    return;
  }
  const pane = getState().panes[id];
  const lib = pathLib(pane.backend);
  const problem = lib.nameProblem(trimmed);
  if (problem) {
    pushToast(problem);
    return;
  }
  const cwd = pane.cwd;
  const from = lib.join(cwd, oldName);
  const to = lib.join(cwd, trimmed);
  try {
    if (pane.backend.kind === "sftp") {
      await window.crane.sftp.rename(pane.backend.sessionId, from, to);
    } else {
      await window.crane.fs.rename(from, to);
      pushUndo({ type: "rename", from: to, to: from, pane: id });
    }
    await navigate(id, cwd, "none");
    selectNames(id, [trimmed]);
  } catch (err) {
    fail(err);
  }
}

export function cancelRename(id: PaneId): void {
  setRenaming(id, null);
}

export async function newFolder(id: PaneId): Promise<void> {
  if (!requireUsable(id)) return;
  const pane = getState().panes[id];
  const cwd = pane.cwd;
  if (!cwd) return;
  try {
    const name =
      pane.backend.kind === "sftp"
        ? await window.crane.sftp.mkdirUnique(pane.backend.sessionId, cwd)
        : localPath.basename(await window.crane.fs.mkdirUnique(cwd));
    await navigate(id, cwd, "none");
    selectNames(id, [name]);
    setRenaming(id, name);
  } catch (err) {
    fail(err);
  }
}

export async function trashSelection(id: PaneId): Promise<void> {
  if (!requireUsable(id)) return;
  const entries = selectedEntries(id);
  if (entries.length === 0) return;
  const pane = getState().panes[id];
  if (pane.backend.kind === "sftp") {
    setConfirmDelete({ paneId: id, names: entries.map((e) => e.name) });
    return;
  }
  try {
    await window.crane.fs.trash(entries.map((e) => e.path));
    refreshBoth();
  } catch (err) {
    fail(err);
    refreshBoth();
  }
}

/** Runs after the user confirms a permanent remote delete. */
export async function confirmedRemoteDelete(id: PaneId, names: string[]): Promise<void> {
  const pane = getState().panes[id];
  if (pane.backend.kind !== "sftp") return;
  const paths = names.map((n) => remotePath.join(pane.cwd, n));
  try {
    await window.crane.sftp.remove(pane.backend.sessionId, paths);
  } catch (err) {
    fail(err);
  }
  refreshBoth();
}

export function copySelection(id: PaneId): void {
  if (!requireUsable(id)) return;
  const entries = selectedEntries(id);
  if (entries.length === 0) return;
  const pane = getState().panes[id];
  clipboard = {
    endpoint: pane.backend.kind === "sftp" ? { kind: "sftp", sessionId: pane.backend.sessionId } : { kind: "local" },
    base: pane.cwd,
    names: entries.map((e) => e.name),
  };
}

export async function paste(id: PaneId): Promise<void> {
  if (!clipboard || clipboard.names.length === 0) return;
  if (!requireUsable(id)) return;
  const pane = getState().panes[id];
  if (pane.backend.kind === "none") return;
  const to: EndpointRef =
    pane.backend.kind === "sftp" ? { kind: "sftp", sessionId: pane.backend.sessionId } : { kind: "local" };
  try {
    await window.crane.transfer.enqueue({
      from: clipboard.endpoint,
      to,
      sourceBase: clipboard.base,
      names: clipboard.names,
      destDir: pane.cwd,
    });
  } catch (err) {
    fail(err);
  }
}

/** F5/⌘D: copy the selection to the other pane via the transfer queue. */
export async function copyToOther(id: PaneId): Promise<void> {
  if (!requireUsable(id)) return;
  const entries = selectedEntries(id);
  if (entries.length === 0) return;
  await enqueuePaneCopy(
    id,
    otherPane(id),
    entries.map((e) => e.name),
  );
}

export async function moveToOther(id: PaneId): Promise<void> {
  if (!requireUsable(id)) return;
  if (getState().panes[otherPane(id)].view === "terminal") return;
  if (getState().panes[id].backend.kind !== "local" || getState().panes[otherPane(id)].backend.kind !== "local") {
    pushToast("Remote moves are copy-only in the beta — use F5, then delete", "info");
    return;
  }
  const entries = selectedEntries(id);
  if (entries.length === 0) return;
  const srcDir = getState().panes[id].cwd;
  const destDir = getState().panes[otherPane(id)].cwd;
  if (srcDir === destDir) return;
  try {
    const moved = await window.crane.fs.move(
      entries.map((e) => e.path),
      destDir,
    );
    if (moved.length > 0) pushUndo({ type: "move", paths: moved, backTo: srcDir, pane: id });
    refreshBoth();
    selectNames(
      otherPane(id),
      moved.map((p) => localPath.basename(p)),
    );
  } catch (err) {
    fail(err);
    refreshBoth();
  }
}

export async function undo(): Promise<void> {
  const entry = undoStack.pop();
  if (!entry) return;
  try {
    if (entry.type === "rename") {
      await window.crane.fs.rename(entry.from, entry.to);
      refreshBoth();
      const pane = getState().panes[entry.pane];
      if (pane.cwd === localPath.dirname(entry.to)) {
        selectNames(entry.pane, [localPath.basename(entry.to)]);
      }
    } else {
      await window.crane.fs.move(entry.paths, entry.backTo);
      refreshBoth();
    }
  } catch (err) {
    fail(err);
    refreshBoth();
  }
}

export function openEntry(id: PaneId, entry: Entry): void {
  if (isDirLike(entry)) {
    void navigate(id, entry.path);
    return;
  }
  const backend = getState().panes[id].backend;
  if (backend.kind === "local") {
    window.crane.fs.open(entry.path).catch(fail);
  } else if (backend.kind === "sftp" && entry.kind === "file") {
    window.crane.edit.open(backend.sessionId, entry.path).catch(fail);
  }
}

export function openSelection(id: PaneId): void {
  if (!requireUsable(id)) return;
  for (const entry of selectedEntries(id)) {
    openEntry(id, entry);
  }
}

export function revealSelection(id: PaneId): void {
  if (!requireLocal(id)) return;
  if (!requireUsable(id)) return;
  for (const entry of selectedEntries(id)) {
    window.crane.fs.reveal(entry.path).catch(fail);
  }
}

export function hasClipboard(): boolean {
  return clipboard !== null && clipboard.names.length > 0;
}

export async function showRowContextMenu(id: PaneId, entry: Entry): Promise<void> {
  const pane = getState().panes[id];
  if (!pane.selected.has(entry.name)) selectNames(id, [entry.name]);
  if (pane.backend.kind === "sftp") {
    const selected = getState().panes[id].selected;
    const singleRemote = selected.size === 1;
    const usable = isUsable(pane);
    const sessionId = pane.backend.sessionId;
    const other = getState().panes[otherPane(id)].backend;
    const items: ContextMenuItem[] = [
      ...(isDirLike(entry) ? [{ id: "open", label: "Open", enabled: usable }] : []),
      ...(singleRemote && entry.kind === "file" ? [{ id: "edit", label: "Edit in External Editor", enabled: usable }] : []),
      { type: "separator" },
      ...(singleRemote ? [{ id: "rename", label: "Rename", enabled: usable }] : []),
      { id: "copy", label: "Copy", enabled: usable },
      {
        id: "transferToOther",
        label: other.kind === "sftp" ? "Transfer to Other Server" : "Transfer to Local",
        enabled: usable && other.kind !== "none",
      },
      { type: "separator" },
      { id: "delete", label: "Delete", enabled: usable },
      { type: "separator" },
      { id: "refresh", label: "Refresh" },
    ];
    const remoteChoice = await window.crane.ui.contextMenu(items);
    switch (remoteChoice) {
      case "open":
        openSelection(id);
        break;
      case "edit":
        window.crane.edit.open(sessionId, entry.path).catch(fail);
        break;
      case "copy":
        copySelection(id);
        break;
      case "transferToOther":
        void copyToOther(id);
        break;
      case "rename":
        beginRename(id);
        break;
      case "delete":
        void trashSelection(id);
        break;
      case "refresh":
        refresh(id);
        break;
    }
    return;
  }
  const single = getState().panes[id].selected.size === 1;
  const usable = isUsable(getState().panes[id]);
  const other = getState().panes[otherPane(id)].backend;
  const items: ContextMenuItem[] = [
    { id: "open", label: "Open", enabled: usable },
    { id: "reveal", label: platform.reveal, enabled: usable },
    { type: "separator" },
    ...(single ? [{ id: "rename", label: "Rename", enabled: usable }] : []),
    { id: "copy", label: "Copy", enabled: usable },
    {
      id: "transferToOther",
      label: other.kind === "sftp" ? "Transfer to Remote" : "Transfer to Other Pane",
      enabled: usable && other.kind !== "none",
    },
    { type: "separator" },
    { id: "trash", label: platform.moveToTrash, enabled: usable },
  ];
  const choice = await window.crane.ui.contextMenu(items);
  switch (choice) {
    case "open":
      openSelection(id);
      break;
    case "reveal":
      revealSelection(id);
      break;
    case "rename":
      beginRename(id);
      break;
    case "copy":
      copySelection(id);
      break;
    case "transferToOther":
      void copyToOther(id);
      break;
    case "trash":
      void trashSelection(id);
      break;
  }
}

export async function showBackgroundContextMenu(id: PaneId): Promise<void> {
  if (getState().panes[id].backend.kind === "sftp") {
    const usable = isUsable(getState().panes[id]);
    const remoteChoice = await window.crane.ui.contextMenu([
      { id: "newFolder", label: "New Folder", enabled: usable },
      { id: "paste", label: "Paste", enabled: usable && hasClipboard() },
      { type: "separator" },
      { id: "bookmark", label: "Bookmark This Folder…" },
      compareFoldersMenuItem(id, getState()),
      { id: "refresh", label: "Refresh" },
    ]);
    if (remoteChoice === "bookmark") requestBookmarkPane(id);
    else if (remoteChoice === "compare") requestComparePane(id);
    else if (remoteChoice === "newFolder") void newFolder(id);
    else if (remoteChoice === "paste") void paste(id);
    else if (remoteChoice === "refresh") refresh(id);
    return;
  }
  const usable = isUsable(getState().panes[id]);
  const choice = await window.crane.ui.contextMenu([
    { id: "newFolder", label: "New Folder", enabled: usable },
    { id: "paste", label: "Paste", enabled: usable && hasClipboard() },
    { type: "separator" },
    { id: "bookmark", label: "Bookmark This Folder…" },
    compareFoldersMenuItem(id, getState()),
    { id: "refresh", label: "Refresh" },
  ]);
  switch (choice) {
    case "bookmark":
      requestBookmarkPane(id);
      break;
    case "compare":
      requestComparePane(id);
      break;
    case "newFolder":
      void newFolder(id);
      break;
    case "paste":
      void paste(id);
      break;
    case "refresh":
      refresh(id);
      break;
  }
}
