/** Serializable error envelope crossing the IPC boundary. */
export interface IpcError {
  code: string;
  message: string;
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: IpcError };

export interface ContextMenuItem {
  id?: string;
  label?: string;
  enabled?: boolean;
  /** Second line under the label (macOS 14.4+), e.g. why an item is disabled. */
  sublabel?: string;
  /** Hover text on macOS; repeats the sublabel for older systems. */
  toolTip?: string;
  type?: "separator";
}
