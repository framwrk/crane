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

/** How many times the pane grid asked for focus. */
const focused: string[] = [];
const paneGrid = {
  focus: (options?: { preventScroll?: boolean }): void => {
    focused.push(`grid:${options?.preventScroll === true}`);
  },
};

/** Where the "user" is: the left terminal, the right pane's rename input, or nowhere. */
type FocusSpot = "left-terminal" | "right-rename" | "body";
const renameInput = { name: "rename-input", focused: true };
let spot: FocusSpot = "left-terminal";

const element = (claimsPane: boolean): { closest(selector: string): unknown } => ({
  closest: (selector: string): unknown => (claimsPane && selector.includes('data-pane="left"') ? paneGrid : null),
});
const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalBody = (globalThis as { document?: { body?: unknown } }).document?.body;
const originalRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;

function installDocument(): void {
  const body = { tag: "body" };
  const activeElement =
    spot === "left-terminal" ? element(true) : spot === "right-rename" ? { ...renameInput, ...element(false) } : body;
  (globalThis as unknown as { document: unknown }).document = {
    activeElement,
    body,
    querySelector: (selector: string): unknown => (selector.includes('[role="grid"]') ? paneGrid : null),
  };
}

let terminal: typeof import("../src/renderer/src/store/terminal.store");

beforeAll(async () => {
  (globalThis as unknown as { window: unknown }).window = fakeWindow;
  installDocument();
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
  renameInput.focused = true;
  spot = "left-terminal";
  installDocument();
  setPaneTerminal("left", { view: "terminal", terminalId: "t-left" });
  setPaneTerminal("right", { view: "files", terminalId: null });
});

afterAll(() => {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as unknown as { window: unknown }).window = originalWindow;
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document;
  else (globalThis as unknown as { document: unknown }).document = originalDocument;
  if (originalBody !== undefined && originalDocument) (originalDocument as { body?: unknown }).body = originalBody;
  if (originalRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  else (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = originalRaf;
});

test("an exit while the terminal had focus returns focus to its pane grid", () => {
  spot = "left-terminal";
  installDocument();
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual(["grid:true"]);
  expect(getState().panes.left.view).toBe("files");
});

test("an exit while focus was elsewhere leaves focus where it was", () => {
  spot = "right-rename";
  installDocument();
  const activeBefore = (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement;
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
  // The rename input keeps focus, so its onBlur never fires and nothing is committed.
  expect((globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement).toBe(activeBefore);
  expect(renameInput.focused).toBe(true);
  expect(getState().panes.left.view).toBe("files");
});

test("an exit for a hidden terminal does not pull focus, even on <body>", () => {
  spot = "body";
  installDocument();
  setPaneTerminal("left", { view: "files" });
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
});

test("a local shell error reads as a closed terminal, not a disconnected host", () => {
  spot = "left-terminal";
  installDocument();
  exitCallback?.({ terminalId: "t-left", reason: "error", message: "ioctl(2) failed" });
  const messages = getState().toasts.map((toast) => toast.message);
  expect(messages).toContain("Terminal closed: ioctl(2) failed");
  expect(messages.some((message) => message.includes("disconnected"))).toBe(false);
});
