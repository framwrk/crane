import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { dismissToast, getState, setPaneTerminal } from "../src/renderer/src/store/pane.store";
import type { TerminalExitEvent } from "../src/shared/terminal/terminal.types";

let exitCallback: ((event: TerminalExitEvent) => void) | null = null;
const fakeWindow = {
  crane: {
    terminal: {
      onData: () => () => {},
      onExit: (callback: (event: TerminalExitEvent) => void): (() => void) => {
        exitCallback = callback;
        return () => {
          exitCallback = null;
        };
      },
      onToggleRequest: () => () => {},
    },
  },
};

/** The element focus lands on, or how many times the grid was focused. */
const focused: string[] = [];
const paneGrid = {
  focus: (options?: { preventScroll?: boolean }): void => {
    focused.push(`grid:${options?.preventScroll === true}`);
  },
};

const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;

/** Active element whose `closest` claims (or denies) the terminal's container. */
function setActiveElement(insideTerminal: boolean): void {
  (globalThis as unknown as { document: unknown }).document = {
    activeElement: {
      closest: (selector: string): unknown => (insideTerminal && selector.includes("data-terminal-id") ? paneGrid : null),
    },
    querySelector: (selector: string): unknown => (selector.includes('[role="grid"]') ? paneGrid : null),
  };
}

let terminal: typeof import("../src/renderer/src/store/terminal.store");

beforeAll(async () => {
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  setActiveElement(true);
  (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (fn: () => void): number => {
    fn();
    return 0;
  };
  terminal = await import("../src/renderer/src/store/terminal.store");
  terminal.initTerminalEvents();
});

beforeEach(() => {
  for (const toast of getState().toasts) dismissToast(toast.id);
  focused.length = 0;
  setPaneTerminal("left", { view: "terminal", terminalId: "t-left" });
  setPaneTerminal("right", { view: "files", terminalId: null });
});

afterAll(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as unknown as { window: unknown }).window = originalWindow;
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as unknown as { document: unknown }).document = originalDocument;
  if (originalRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  else (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = originalRaf;
});

test("an exit while the terminal had focus returns focus to its pane grid", () => {
  setActiveElement(true);
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual(["grid:true"]);
  expect(getState().panes.left.view).toBe("files");
});

test("an exit while focus was elsewhere leaves focus where it was", () => {
  setActiveElement(false);
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
  expect(getState().panes.left.view).toBe("files");
});

test("a local shell error reads as a closed terminal, not a disconnected host", () => {
  setActiveElement(true);
  exitCallback?.({ terminalId: "t-left", reason: "error", message: "ioctl(2) failed" });
  const messages = getState().toasts.map((toast) => toast.message);
  expect(messages).toContain("Terminal closed: ioctl(2) failed");
  expect(messages.some((message) => message.includes("disconnected"))).toBe(false);
});
