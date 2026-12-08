import { closePromptCopy, closeTarget } from "../src/renderer/src/lib/close-window.utils";
import { describe, expect, test } from "bun:test";
import { closeWindowAccelerator } from "../src/shared/keybindings/keybinding.utils";
import { defaultBindings } from "../src/shared/keybindings/keybinding.constants";

interface TestPanes {
  left: { backend: { kind: string } };
  right: { backend: { kind: string } };
}

const panes = (left: string, right: string): TestPanes => ({
  left: { backend: { kind: left } },
  right: { backend: { kind: right } },
});

describe("closeTarget", () => {
  test("does nothing while an in-app modal owns the interaction", () => {
    expect(closeTarget({ panes: panes("sftp", "local"), active: "left", modalOpen: true, viaShortcut: true })).toEqual({
      kind: "none",
    });
  });

  test("disconnects the active server", () => {
    expect(closeTarget({ panes: panes("sftp", "local"), active: "left", modalOpen: false, viaShortcut: false })).toEqual({
      kind: "disconnect",
      paneId: "left",
    });
    expect(closeTarget({ panes: panes("local", "sftp"), active: "right", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "disconnect",
      paneId: "right",
    });
  });

  test("disconnects the other pane when the active pane is local (D2)", () => {
    expect(closeTarget({ panes: panes("local", "sftp"), active: "left", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "disconnect",
      paneId: "right",
    });
    expect(closeTarget({ panes: panes("sftp", "local"), active: "right", modalOpen: false, viaShortcut: false })).toEqual({
      kind: "disconnect",
      paneId: "left",
    });
  });

  test("closes only for the real ⌘W accelerator when no server is connected", () => {
    expect(closeTarget({ panes: panes("local", "none"), active: "left", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "close",
    });
    expect(closeTarget({ panes: panes("local", "local"), active: "left", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "close",
    });
    expect(closeTarget({ panes: panes("local", "none"), active: "left", modalOpen: false, viaShortcut: false })).toEqual({
      kind: "none",
    });
  });

  test("picks the active pane when both are remote", () => {
    expect(closeTarget({ panes: panes("sftp", "sftp"), active: "left", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "disconnect",
      paneId: "left",
    });
    expect(closeTarget({ panes: panes("sftp", "sftp"), active: "right", modalOpen: false, viaShortcut: true })).toEqual({
      kind: "disconnect",
      paneId: "right",
    });
  });
});

describe("closeWindowAccelerator", () => {
  test("stays off while Disconnect from Server owns ⌘W", () => {
    expect(closeWindowAccelerator(defaultBindings(), false)).toBeUndefined();
  });

  test("takes ⌘W when Disconnect is rebound or unbound", () => {
    expect(closeWindowAccelerator({ ...defaultBindings(), "panels.closeRemotePane": "cmd+shift+w" }, false)).toBe("Cmd+W");
    expect(closeWindowAccelerator({ ...defaultBindings(), "panels.closeRemotePane": null }, false)).toBe("Cmd+W");
  });

  test("leaves ⌘W to another command that owns it", () => {
    expect(
      closeWindowAccelerator({ ...defaultBindings(), "panels.closeRemotePane": null, "navigation.refresh": "cmd+w" }, false),
    ).toBeUndefined();
  });

  test("is suppressed while recording a shortcut", () => {
    expect(closeWindowAccelerator({ ...defaultBindings(), "panels.closeRemotePane": "cmd+shift+w" }, true)).toBeUndefined();
  });
});

describe("closePromptCopy", () => {
  test("remote only", () => {
    expect(closePromptCopy({ remote: 1, transfers: 0, mode: "close" })).toEqual({
      title: "Close the window?",
      body: "You’re connected to 1 server. Closing the window disconnects it.",
      confirm: "Close",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 2, transfers: 0, mode: "close" }).body).toBe(
      "You’re connected to 2 servers. Closing the window disconnects them.",
    );
  });

  test("transfers only, singular and plural", () => {
    expect(closePromptCopy({ remote: 0, transfers: 1, mode: "close" })).toEqual({
      title: "Close the window?",
      body: "1 transfer is in progress. Closing the window cancels it and removes its partial files.",
      confirm: "Close",
      destructive: true,
    });
    expect(closePromptCopy({ remote: 0, transfers: 3, mode: "close" }).body).toBe(
      "3 transfers are in progress. Closing the window cancels them and removes their partial files.",
    );
  });

  test("both, with each part pluralised", () => {
    expect(closePromptCopy({ remote: 1, transfers: 1, mode: "close" }).body).toBe(
      "1 transfer is in progress and you’re connected to 1 server. Closing the window cancels the transfer and disconnects.",
    );
    expect(closePromptCopy({ remote: 2, transfers: 3, mode: "close" }).body).toBe(
      "3 transfers are in progress and you’re connected to 2 servers. Closing the window cancels the transfers and disconnects.",
    );
  });

  test("quit uses the same counts with Quit wording", () => {
    expect(closePromptCopy({ remote: 1, transfers: 0, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "You’re connected to 1 server. Quitting Crane disconnects it.",
      confirm: "Quit",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 0, transfers: 2, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "2 transfers are in progress. Quitting Crane cancels them and removes their partial files.",
      confirm: "Quit",
      destructive: true,
    });
    expect(closePromptCopy({ remote: 2, transfers: 1, mode: "quit" }).body).toBe(
      "1 transfer is in progress and you’re connected to 2 servers. Quitting Crane cancels the transfer and disconnects.",
    );
  });
});
