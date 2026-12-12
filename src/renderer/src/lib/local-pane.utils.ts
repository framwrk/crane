import { paneHostLabel } from "./pane-host.utils";

export type LocalPaneId = "left" | "right";

export interface LocalPaneBackend {
  kind: "local" | "none" | "sftp";
  sessionId?: string;
  host?: string;
  status?: string;
  s3?: { bucket?: string };
  smbShare?: string;
}

export interface LocalPaneLike {
  backend: LocalPaneBackend;
}

export interface PaneLayout {
  panes: Record<LocalPaneId, LocalPaneLike>;
  active: LocalPaneId;
  connecting: boolean;
}

export type LocalPanePlacement =
  | { kind: "unavailable" }
  | { kind: "open"; paneId: LocalPaneId }
  | { kind: "confirm"; paneId: LocalPaneId; sessionId: string; server: string };

export type SidebarClickTarget =
  | { kind: "navigate"; paneId: LocalPaneId }
  | { kind: "open"; paneId: LocalPaneId }
  | { kind: "confirm"; paneId: LocalPaneId; sessionId: string; server: string }
  | { kind: "wait" };

export type CloseLocalTarget = { kind: "close"; paneId: LocalPaneId } | { kind: "none" };

const PANES: readonly LocalPaneId[] = ["left", "right"];

export function localPaneCount(panes: Record<LocalPaneId, LocalPaneLike>): number {
  return PANES.filter((id) => panes[id].backend.kind === "local").length;
}

/** Toolbar button visible, File item enabled, sidebar item listed. */
export function canOpenLocalPane(layout: PaneLayout): boolean {
  return localPaneCount(layout.panes) < 2 && !layout.connecting;
}

/** The toolbar keeps its slot while connecting (disabled); it is hidden only with two Local panes. */
export function showOpenLocalPaneButton(panes: Record<LocalPaneId, LocalPaneLike>): boolean {
  return localPaneCount(panes) < 2;
}

function serverOf(pane: LocalPaneLike): { sessionId: string; server: string } | null {
  const backend = pane.backend;
  if (backend.kind !== "sftp" || !backend.sessionId || !backend.host) return null;
  return {
    sessionId: backend.sessionId,
    server: paneHostLabel(backend.host, { bucket: backend.s3?.bucket, share: backend.smbShare }),
  };
}

function emptyPane(panes: Record<LocalPaneId, LocalPaneLike>): LocalPaneId | null {
  for (const id of PANES) if (panes[id].backend.kind === "none") return id;
  return null;
}

/** Where Open New Local Pane goes, or which server must be dropped first. */
export function localPanePlacement(layout: PaneLayout): LocalPanePlacement {
  if (localPaneCount(layout.panes) === 2) return { kind: "unavailable" };
  if (layout.connecting) return { kind: "unavailable" };

  const empty = emptyPane(layout.panes);
  if (empty) return { kind: "open", paneId: empty };

  const paneId: LocalPaneId =
    layout.panes.left.backend.kind === "local" ? "right" : layout.panes.right.backend.kind === "local" ? "left" : layout.active;
  const server = serverOf(layout.panes[paneId]);
  // A server pane without a usable identity must never be replaced without
  // its confirm (the session id is what the dialog re-checks before dropping it).
  if (!server) return { kind: "unavailable" };
  return { kind: "confirm", paneId, ...server };
}

/** What a sidebar location click does in the current layout. */
export function sidebarClickTarget(layout: PaneLayout): SidebarClickTarget {
  if (localPaneCount(layout.panes) === 2) return { kind: "navigate", paneId: layout.active };

  const local = PANES.find((id) => layout.panes[id].backend.kind === "local");
  if (local) return { kind: "navigate", paneId: local };

  const empty = emptyPane(layout.panes);
  if (layout.connecting) return { kind: "wait" };
  if (empty) return { kind: "open", paneId: empty };

  const server = serverOf(layout.panes[layout.active]);
  if (!server) return { kind: "wait" };
  return { kind: "confirm", paneId: layout.active, ...server };
}

/** Sidebar highlight follows the Local pane a click would use. */
export function sidebarHighlightPane(layout: PaneLayout): LocalPaneId | null {
  if (layout.panes[layout.active].backend.kind === "local") return layout.active;
  for (const id of PANES) if (layout.panes[id].backend.kind === "local") return id;
  return null;
}

/** Close Local Pane / ⌘W: only with two Local panes and no connection opening. */
export function closeLocalPaneTarget(layout: PaneLayout, paneId: LocalPaneId): CloseLocalTarget {
  if (layout.connecting || localPaneCount(layout.panes) !== 2) return { kind: "none" };
  if (layout.panes[paneId].backend.kind !== "local") return { kind: "none" };
  return { kind: "close", paneId };
}
