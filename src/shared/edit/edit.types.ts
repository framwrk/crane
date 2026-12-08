export interface EditEventPayload {
  kind: "uploaded" | "error";
  remotePath: string;
  localPath: string;
  message?: string;
}

/** Unseen edited files kept when an upload could not finish. */
export interface RecoveredEditsNotice {
  count: number;
  folder: string;
  ids: string[];
}
