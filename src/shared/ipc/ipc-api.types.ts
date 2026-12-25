/** How the File → Disconnect from Server item was invoked. */
export interface CloseRequestPayload {
  /** True only for a real menu accelerator, never for a mouse click. */
  triggeredByAccelerator: boolean;
  /** True when Disconnect from Server still holds ⌘W. */
  ownsCloseKey: boolean;
}

/** Live work counts shown in the close or quit confirmation. */
export interface ClosePromptCounts {
  remote: number;
  transfers: number;
  editedFiles: number;
  /**
   * How many of `transfers` Quit saves for the next launch instead of
   * cancelling. Closing the window never keeps them, so it is ignored there.
   */
  keptTransfers?: number;
}

/** A close or quit confirmation sent to the renderer, with its acknowledgement id. */
export interface ClosePromptRequest extends ClosePromptCounts {
  requestId: string;
}

/** Local Finder paths the destination cannot take, resolved on the real filesystem. */
export interface LocalDropIdentity {
  /** False when the destination could not be resolved; the drop must be refused. */
  resolved: boolean;
  /** Items that already live in the destination folder. */
  sameFolder: string[];
  /** Folders that equal or contain the destination folder. */
  containers: string[];
}
