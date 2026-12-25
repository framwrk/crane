import {
  type PaneId,
  getState,
  navigate,
  pushToast,
  setActive,
  setBackend,
  setReplacePanePrompt,
} from "./pane.store";
import { type PaneLayout, type SidebarClickTarget, localPanePlacement, sidebarClickTarget } from "../lib/local-pane.utils";
import { endPaneSession } from "./sftp.store";
import { focusPaneFiles } from "../lib/pane-focus.utils";
import { isModalOpen } from "./modal.store";

function layout(): PaneLayout {
  const state = getState();
  return { panes: state.panes, active: state.active, connecting: state.connecting !== null };
}

function waitToast(): void {
  const pending = getState().connecting;
  if (pending) pushToast(`Connecting to ${pending.label} — wait for it to finish`, "info");
}

async function homeDir(): Promise<string> {
  return window.crane.fs.homeDir();
}

/** Put a Local pane in a slot at `path` (or Home), make it active and focus it. */
async function placeLocalPane(paneId: PaneId, path?: string): Promise<void> {
  setBackend(paneId, { kind: "local" });
  setActive(paneId);
  await navigate(paneId, path ?? (await homeDir()), "replace");
  focusPaneFiles(paneId);
}

/** ⇧⌘K, the toolbar button, the File menu item and sidebar Open in New Pane. */
export async function openNewLocalPane(path?: string, locationName?: string): Promise<void> {
  if (isModalOpen()) return;
  const placement = localPanePlacement(layout());
  if (placement.kind === "unavailable") {
    waitToast();
    return;
  }
  if (placement.kind === "open") {
    try {
      await placeLocalPane(placement.paneId, path);
    } catch (err) {
      pushToast((err as Error).message);
    }
    return;
  }
  setReplacePanePrompt({
    paneId: placement.paneId,
    sessionId: placement.sessionId,
    server: placement.server,
    ...(path ? { path } : {}),
    ...(locationName ? { locationName } : {}),
    source: "new",
  });
}

/** A click on a local sidebar location (rule 5). */
export async function openSidebarLocation(path: string, locationName: string): Promise<void> {
  if (isModalOpen()) return;
  const target: SidebarClickTarget = sidebarClickTarget(layout());
  if (target.kind === "wait") {
    waitToast();
    return;
  }
  if (target.kind === "navigate") {
    setActive(target.paneId);
    await navigate(target.paneId, path);
    return;
  }
  if (target.kind === "open") {
    try {
      await placeLocalPane(target.paneId, path);
    } catch (err) {
      pushToast((err as Error).message);
    }
    return;
  }
  setReplacePanePrompt({
    paneId: target.paneId,
    sessionId: target.sessionId,
    server: target.server,
    path,
    locationName,
    source: "sidebar",
  });
}

/** Disconnect the confirmed server, then open a Local pane in its slot. */
export async function confirmReplacePane(): Promise<void> {
  const prompt = getState().replacePanePrompt;
  if (!prompt) return;
  setReplacePanePrompt(null);

  const backend = getState().panes[prompt.paneId].backend;
  if (backend.kind !== "sftp" || backend.sessionId !== prompt.sessionId) {
    // The pane changed while the dialog was open: decide again against the
    // new layout instead of disconnecting a session the user never saw.
    await decideAgain(prompt);
    return;
  }

  // Disconnecting is async: the pane could be swapped or reconnected while
  // the old session closes, so check its identity again before replacing it.
  // Identity (not a generation) is the right signal: a quiet auto-refresh also
  // bumps the generation and must not turn this into a second confirm.
  await endPaneSession(prompt.paneId);
  const after = getState().panes[prompt.paneId].backend;
  if (after.kind !== "sftp" || after.sessionId !== prompt.sessionId) {
    await decideAgain(prompt);
    return;
  }

  try {
    await placeLocalPane(prompt.paneId, prompt.path);
  } catch (err) {
    pushToast((err as Error).message);
  }
}

/** Re-run the placement decision for a confirm whose pane changed underneath it. */
async function decideAgain(prompt: { path?: string; locationName?: string; source: "new" | "sidebar" }): Promise<void> {
  if (prompt.source === "sidebar") await openSidebarLocation(prompt.path ?? "", prompt.locationName ?? "");
  else await openNewLocalPane(prompt.path, prompt.locationName);
}

/** Cancel keeps the server connected and changes nothing. */
export function cancelReplacePane(): void {
  setReplacePanePrompt(null);
}
