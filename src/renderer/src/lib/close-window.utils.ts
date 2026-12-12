export type CloseTarget =
  | { kind: "disconnect"; paneId: "left" | "right" }
  | { kind: "closeLocal"; paneId: "left" | "right" }
  | { kind: "close" }
  | { kind: "none" };

interface CloseTargetPane {
  backend: { kind: string };
}

/**
 * Decide what ⌘W / File → Disconnect from Server should do. The menu owns the
 * shortcut, so a mouse click never closes the window; only a real ⌘W
 * accelerator falls back to closing when no server is connected.
 */
export function closeTarget(input: {
  panes: Record<"left" | "right", CloseTargetPane>;
  active: "left" | "right";
  modalOpen: boolean;
  triggeredByAccelerator: boolean;
  ownsCloseKey: boolean;
}): CloseTarget {
  if (input.modalOpen) return { kind: "none" };

  const isRemote = (paneId: "left" | "right"): boolean => input.panes[paneId].backend.kind === "sftp";
  if (isRemote(input.active)) return { kind: "disconnect", paneId: input.active };

  const other = input.active === "left" ? "right" : "left";
  if (isRemote(other)) return { kind: "disconnect", paneId: other };

  // Two Local panes: ⌘W closes the active one and leaves the window open.
  const isLocal = (paneId: "left" | "right"): boolean => input.panes[paneId].backend.kind === "local";
  if (isLocal("left") && isLocal("right")) return { kind: "closeLocal", paneId: input.active };

  // A rebound Disconnect key must not inherit the ⌘W close fallback.
  return input.triggeredByAccelerator && input.ownsCloseKey ? { kind: "close" } : { kind: "none" };
}
