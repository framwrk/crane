export type PromptMode = "close" | "quit";

/**
 * Tracks the close and quit prompt IDs. Quit stays dominant so a window close
 * during a pending quit cannot orphan the quit acknowledgement.
 */
export class ClosePromptState {
  closeId: string | null = null;
  quitId: string | null = null;

  request(mode: PromptMode, id: string): boolean {
    if (mode === "close" && this.quitId) return false;
    this.closeId = mode === "close" ? id : null;
    this.quitId = mode === "quit" ? id : null;
    return true;
  }

  cancel(id: string): boolean {
    if (this.closeId !== id && this.quitId !== id) return false;
    this.closeId = null;
    this.quitId = null;
    return true;
  }

  clearClose(): void {
    this.closeId = null;
  }

  clearQuit(): void {
    this.quitId = null;
  }
}
