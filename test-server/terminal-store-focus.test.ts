import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  closeLocalPane,
  dismissToast,
  getState,
  setBackend,
  setPaneTerminal,
  setSettingsOpen,
} from "../src/renderer/src/store/pane.store";
import type { TerminalExitEvent } from "../src/shared/terminal/terminal.types";

let exitCallback: ((event: TerminalExitEvent) => void) | null = null;
/** When set, opening a local terminal rejects with it, as a slow open can. */
let openLocalError: Error | null = null;
/** When set, the next local open stays pending until pendingReject runs. */
let openLocalPending = false;
let pendingReject: ((error: Error) => void) | null = null;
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
      openLocal: (): Promise<void> => {
        if (openLocalPending) {
          return new Promise<void>((_, reject) => {
            pendingReject = reject;
          });
        }
        return openLocalError ? Promise.reject(openLocalError) : Promise.resolve();
      },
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

const PANE = '[data-pane="left"]';
const TERMINAL = '[data-pane="left"] [data-terminal-id]';

/**
 * Where the "user" is: this terminal, this pane's path editor, the other
 * pane's rename input, or nowhere.
 */
type FocusSpot = "left-terminal" | "left-path" | "right-rename" | "body";
const renameInput = { name: "rename-input", focused: true };
let spot: FocusSpot = "left-terminal";

const enclosingPane = { id: "pane" };

/** An element that closest() places inside the given selectors, no others. */
const element = (enclosing: string[]): { closest(selector: string): unknown } => ({
  closest: (selector: string): unknown => (enclosing.includes(selector) ? enclosingPane : null),
});
const originalWindow = (globalThis as { window?: unknown }).window;
const originalDocument = (globalThis as { document?: unknown }).document;
const originalBody = (globalThis as { document?: { body?: unknown } }).document?.body;
const originalRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;

function installDocument(): void {
  const body = { tag: "body" };
  const activeElement =
    spot === "left-terminal"
      ? element([PANE, TERMINAL])
      : spot === "left-path"
        ? element([PANE])
        : spot === "right-rename"
          ? { ...renameInput, ...element([]) }
          : body;
  (globalThis as unknown as { document: unknown }).document = {
    activeElement,
    body,
    querySelector: (selector: string): unknown => (selector.includes('[role="grid"]') ? paneGrid : null),
  };
}

function activeElement(): unknown {
  return (globalThis as unknown as { document: { activeElement: unknown } }).document.activeElement;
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
  openLocalError = null;
  openLocalPending = false;
  pendingReject = null;
  spot = "left-terminal";
  setSettingsOpen(false);
  installDocument();
  // Test files can share one process, and an earlier one may leave a pane on a server.
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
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
  const activeBefore = activeElement();
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
  // The rename input keeps focus, so its onBlur never fires and nothing is committed.
  expect(activeElement()).toBe(activeBefore);
  expect(renameInput.focused).toBe(true);
  expect(getState().panes.left.view).toBe("files");
});

test("an exit while this pane's path editor has focus leaves the path editor alone", () => {
  spot = "left-path";
  installDocument();
  const activeBefore = activeElement();
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  // Focus stays in the pane but outside the terminal, so its onBlur never fires
  // and the half-typed path is not dropped.
  expect(focused).toEqual([]);
  expect(activeElement()).toBe(activeBefore);
  expect(getState().panes.left.view).toBe("files");
});

test("an exit while a dialog is open leaves focus alone", () => {
  spot = "left-terminal";
  installDocument();
  setSettingsOpen(true);
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
  expect(getState().panes.left.view).toBe("files");
});

test("a failed open does not pull focus from an editor in the other pane", async () => {
  spot = "right-rename";
  installDocument();
  openLocalError = new Error("timed out");
  await terminal.openTerminal("left", "t-left", 80, 24);
  expect(focused).toEqual([]);
  expect(renameInput.focused).toBe(true);
  expect(getState().panes.left.view).toBe("files");
  expect(getState().toasts.map((toast) => toast.message)).toContain("Couldn’t open a terminal: timed out");
});

test("an exit for a hidden terminal does not pull focus, even on <body>", () => {
  spot = "body";
  installDocument();
  setPaneTerminal("left", { view: "files" });
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual([]);
});

test("an exit with focus on <body> returns focus to the grid", () => {
  spot = "body";
  installDocument();
  exitCallback?.({ terminalId: "t-left", reason: "exit", exitCode: 0 });
  expect(focused).toEqual(["grid:true"]);
  expect(getState().panes.left.view).toBe("files");
});

test("a failed open while focus is in this pane's terminal returns focus to the grid", async () => {
  spot = "left-terminal";
  installDocument();
  openLocalError = new Error("timed out");
  await terminal.openTerminal("left", "t-left", 80, 24);
  expect(focused).toEqual(["grid:true"]);
  expect(getState().panes.left.view).toBe("files");
});

test("a failed open while focus is on <body> returns focus to the grid", async () => {
  spot = "body";
  installDocument();
  openLocalError = new Error("timed out");
  await terminal.openTerminal("left", "t-left", 80, 24);
  expect(focused).toEqual(["grid:true"]);
  expect(getState().panes.left.view).toBe("files");
});

test("a local shell error reads as a closed terminal, not a disconnected host", () => {
  spot = "left-terminal";
  installDocument();
  exitCallback?.({ terminalId: "t-left", reason: "error", message: "ioctl(2) failed" });
  const messages = getState().toasts.map((toast) => toast.message);
  expect(messages).toContain("Terminal closed: ioctl(2) failed");
  expect(messages.some((message) => message.includes("disconnected"))).toBe(false);
});

test("a failed open after the pane moved slots clears the shell id in its new pane", async () => {
  spot = "body";
  installDocument();
  openLocalPending = true;
  setBackend("left", { kind: "local" });
  setBackend("right", { kind: "local" });
  setPaneTerminal("right", { view: "terminal", terminalId: "t-right" });

  const opening = terminal.openTerminal("right", "t-right", 80, 24);
  closeLocalPane("left");
  expect(getState().panes.left.terminalId).toBe("t-right");

  pendingReject?.(new Error("timed out"));
  await opening;
  expect(getState().panes.left.terminalId).toBeNull();
  expect(getState().panes.left.view).toBe("files");
});
