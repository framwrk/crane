import type { HostKeyPrompt } from "@shared/sftp/sftp.types";

export const DEFAULT_HOST_KEY_PROMPT_TIMEOUT_MS = 5 * 60 * 1000;

export interface PromptWebContents {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
  once(event: "destroyed" | "did-start-navigation" | "render-process-gone", listener: (...args: unknown[]) => void): void;
  removeListener(
    event: "destroyed" | "did-start-navigation" | "render-process-gone",
    listener: (...args: unknown[]) => void,
  ): void;
}

export interface PromptWindow {
  isDestroyed(): boolean;
  webContents: PromptWebContents;
  once(event: "closed", listener: () => void): void;
  removeListener(event: "closed", listener: () => void): void;
}

export interface HostKeyPrompterOptions {
  getWindows: () => readonly PromptWindow[];
  channel: string;
  timeoutMs?: number;
  log?: (message: string) => void;
}

/**
 * Coordinates host-key verification prompts between main and renderer windows.
 * Resolves `false` immediately if no live window can receive the prompt, if all
 * receiving windows close/reload/crash before answering, or if the bounded
 * timeout expires. Always cleans up `pendingPrompts` and window listeners.
 */
export class HostKeyPrompter {
  private readonly pendingPrompts = new Map<string, (trust: boolean) => void>();
  private readonly timeoutMs: number;

  constructor(private readonly options: HostKeyPrompterOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HOST_KEY_PROMPT_TIMEOUT_MS;
  }

  pendingCount(): number {
    return this.pendingPrompts.size;
  }

  respond(requestId: string, trust: boolean): void {
    this.pendingPrompts.get(requestId)?.(trust);
  }

  prompt(prompt: HostKeyPrompt): Promise<boolean> {
    const candidates = this.options.getWindows().filter((win) => !win.isDestroyed() && !win.webContents.isDestroyed());
    if (candidates.length === 0) {
      this.options.log?.(`Host key prompt for ${prompt.host}:${prompt.port} rejected: no window available`);
      return Promise.resolve(false);
    }

    const recipients = new Set<PromptWindow>();
    for (const win of candidates) {
      try {
        if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
        win.webContents.send(this.options.channel, prompt);
        recipients.add(win);
      } catch {
        // Window closed between the check and send; try remaining windows.
      }
    }

    if (recipients.size === 0) {
      this.options.log?.(`Host key prompt for ${prompt.host}:${prompt.port} rejected: delivery failed`);
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cleanups: Array<() => void> = [];

      const timer = setTimeout(() => {
        this.options.log?.(
          `Host key prompt for ${prompt.host}:${prompt.port} (${prompt.keyType}) timed out after ${this.timeoutMs}ms`,
        );
        settle(false);
      }, this.timeoutMs);
      timer.unref?.();

      const settle = (trust: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingPrompts.delete(prompt.requestId);
        for (const cleanup of cleanups) {
          try {
            cleanup();
          } catch {
            // Window or webContents may already be torn down.
          }
        }
        resolve(trust);
      };

      const dropRecipient = (win: PromptWindow): void => {
        recipients.delete(win);
        if (recipients.size === 0) {
          settle(false);
        }
      };

      this.pendingPrompts.set(prompt.requestId, settle);

      for (const win of recipients) {
        const onGone = (): void => dropRecipient(win);
        const onNavigate = (_event: unknown, _url?: unknown, isInPlace?: unknown, isMainFrame?: unknown): void => {
          if (isInPlace === true || isMainFrame === false) return;
          dropRecipient(win);
        };
        win.once("closed", onGone);
        win.webContents.once("destroyed", onGone);
        win.webContents.once("render-process-gone", onGone);
        win.webContents.once("did-start-navigation", onNavigate);
        cleanups.push(() => {
          win.removeListener("closed", onGone);
          if (!win.webContents.isDestroyed()) {
            win.webContents.removeListener("destroyed", onGone);
            win.webContents.removeListener("render-process-gone", onGone);
            win.webContents.removeListener("did-start-navigation", onNavigate);
          }
        });
      }
    });
  }
}
