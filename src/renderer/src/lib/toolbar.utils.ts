import type { PaneBackend } from "@/store/pane.store";

/** Toolbar label for the destructive action: remote panes have no Trash. */
export function trashButtonLabel(backend: PaneBackend): "Delete" | "Move to Trash" {
  return backend.kind === "sftp" ? "Delete" : "Move to Trash";
}
