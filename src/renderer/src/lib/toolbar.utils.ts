import type { PaneBackend } from "@/store/pane.store";
import { platform } from "@shared/platform/platform.utils";

/** Toolbar label for the destructive action: remote panes have no Trash. */
export function trashButtonLabel(backend: PaneBackend): string {
  return backend.kind === "sftp" ? "Delete" : platform.moveToTrash;
}
