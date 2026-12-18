import { activationAction, closeWindowRoute } from "../src/main/services/window-lifecycle";
import { describe, expect, test } from "bun:test";
import { closePromptCopy } from "../src/shared/window/close-prompt";
import { closeTarget } from "../src/renderer/src/lib/close-window.utils";
import { closeWindowAccelerator } from "../src/shared/keybindings/keybinding.utils";
import { defaultBindings } from "../src/shared/keybindings/keybinding.constants";
import { recoveredEditsMessage } from "../src/renderer/src/lib/recovered-edits.utils";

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
    expect(
      closeTarget({
        panes: panes("sftp", "local"),
        active: "left",
        modalOpen: true,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "none" });
  });

  test("disconnects the active server", () => {
    expect(
      closeTarget({
        panes: panes("sftp", "local"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: false,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "disconnect", paneId: "left" });
    expect(
      closeTarget({
        panes: panes("local", "sftp"),
        active: "right",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "disconnect", paneId: "right" });
  });

  test("disconnects the other pane when the active pane is local (D2), whatever the key", () => {
    expect(
      closeTarget({
        panes: panes("local", "sftp"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: false,
      }),
    ).toEqual({ kind: "disconnect", paneId: "right" });
    expect(
      closeTarget({
        panes: panes("sftp", "local"),
        active: "right",
        modalOpen: false,
        triggeredByAccelerator: false,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "disconnect", paneId: "left" });
  });

  test("closes only for the real ⌘W accelerator when no server is connected", () => {
    expect(
      closeTarget({
        panes: panes("local", "none"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "close" });
    expect(
      closeTarget({
        panes: panes("local", "local"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "closeLocal", paneId: "left" });
  });

  test("closes the active Local pane, not the window, when both are local", () => {
    for (const active of ["left", "right"] as const) {
      expect(
        closeTarget({
          panes: panes("local", "local"),
          active,
          modalOpen: false,
          triggeredByAccelerator: true,
          ownsCloseKey: true,
        }),
      ).toEqual({ kind: "closeLocal", paneId: active });
    }
    expect(
      closeTarget({
        panes: panes("local", "local"),
        active: "right",
        modalOpen: true,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "none" });
  });

  test("a mouse click or a rebound Disconnect key never closes the window", () => {
    expect(
      closeTarget({
        panes: panes("local", "none"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: false,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "none" });
    expect(
      closeTarget({
        panes: panes("local", "none"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: false,
      }),
    ).toEqual({ kind: "none" });
  });

  test("picks the active pane when both are remote", () => {
    expect(
      closeTarget({
        panes: panes("sftp", "sftp"),
        active: "left",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "disconnect", paneId: "left" });
    expect(
      closeTarget({
        panes: panes("sftp", "sftp"),
        active: "right",
        modalOpen: false,
        triggeredByAccelerator: true,
        ownsCloseKey: true,
      }),
    ).toEqual({ kind: "disconnect", paneId: "right" });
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

describe("closeWindowRoute", () => {
  test("asks the renderer for the fixed accelerator so a modal can ignore it", () => {
    expect(closeWindowRoute({ triggeredByAccelerator: true, rendererCrashed: false })).toBe("renderer");
  });

  test("closes directly for mouse clicks and a crashed renderer", () => {
    expect(closeWindowRoute({ triggeredByAccelerator: false, rendererCrashed: false })).toBe("close");
    expect(closeWindowRoute({ triggeredByAccelerator: true, rendererCrashed: true })).toBe("close");
  });
});

describe("activationAction", () => {
  test("creates immediately when cleanup has settled", () => {
    expect(activationAction({ quitting: false, cleanupPending: false, windowCount: 0 })).toBe("create");
  });

  test("defers while close cleanup is still disconnecting", () => {
    expect(activationAction({ quitting: false, cleanupPending: true, windowCount: 0 })).toBe("defer");
  });

  test("does nothing while quitting or when a window already exists", () => {
    expect(activationAction({ quitting: true, cleanupPending: true, windowCount: 0 })).toBe("none");
    expect(activationAction({ quitting: false, cleanupPending: true, windowCount: 1 })).toBe("none");
    expect(activationAction({ quitting: false, cleanupPending: false, windowCount: 1 })).toBe("none");
  });
});

describe("closePromptCopy", () => {
  test("remote only", () => {
    expect(closePromptCopy({ remote: 1, transfers: 0, editedFiles: 0, mode: "close" })).toEqual({
      title: "Close the window?",
      body: "You’re connected to 1\u00A0server. Closing the window disconnects it.",
      confirm: "Close",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 2, transfers: 0, editedFiles: 0, mode: "close" }).body).toBe(
      "You’re connected to 2\u00A0servers. Closing the window disconnects them.",
    );
  });

  test("transfers only, singular and plural", () => {
    expect(closePromptCopy({ remote: 0, transfers: 1, editedFiles: 0, mode: "close" })).toEqual({
      title: "Close the window?",
      body: "1\u00A0transfer is in progress. Closing the window cancels it and removes its partial files.",
      confirm: "Close",
      destructive: true,
    });
    expect(closePromptCopy({ remote: 0, transfers: 3, editedFiles: 0, mode: "close" }).body).toBe(
      "3\u00A0transfers are in progress. Closing the window cancels them and removes their partial files.",
    );
  });

  test("both, with each part pluralised", () => {
    expect(closePromptCopy({ remote: 1, transfers: 1, editedFiles: 0, mode: "close" }).body).toBe(
      "1\u00A0transfer is in progress and you’re connected to 1\u00A0server. Closing the window cancels the transfer and disconnects.",
    );
    expect(closePromptCopy({ remote: 2, transfers: 3, editedFiles: 0, mode: "close" }).body).toBe(
      "3\u00A0transfers are in progress and you’re connected to 2\u00A0servers. Closing the window cancels the transfers and disconnects.",
    );
  });

  test("quit uses the same counts with Quit wording", () => {
    expect(closePromptCopy({ remote: 1, transfers: 0, editedFiles: 0, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "You’re connected to 1\u00A0server. Quitting Crane disconnects it.",
      confirm: "Quit",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 0, transfers: 2, editedFiles: 0, mode: "quit" }).body).toBe(
      "2\u00A0transfers are in progress. Quitting Crane cancels them and removes their partial files.",
    );
    expect(closePromptCopy({ remote: 2, transfers: 1, editedFiles: 0, mode: "quit" }).body).toBe(
      "1\u00A0transfer is in progress and you’re connected to 2\u00A0servers. Quitting Crane cancels the transfer and disconnects.",
    );
  });

  test("quit explains which transfers are kept for next launch and which are canceled", () => {
    expect(closePromptCopy({ remote: 0, transfers: 1, editedFiles: 0, keptTransfers: 1, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "1\u00A0transfer is in progress. Quitting Crane stops it and keeps it for next launch, where you can review and resume it.",
      confirm: "Quit",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 0, transfers: 3, editedFiles: 0, keptTransfers: 1, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "3\u00A0transfers are in progress. Quitting Crane keeps 1\u00A0transfer for next launch and cancels 2\u00A0others, removing their partial files.",
      confirm: "Quit",
      destructive: true,
    });
    expect(closePromptCopy({ remote: 1, transfers: 2, editedFiles: 0, keptTransfers: 2, mode: "quit" }).body).toBe(
      "2\u00A0transfers are in progress and you’re connected to 1\u00A0server. Quitting Crane stops them and keeps them for next launch, where you can review and resume them. Crane then disconnects.",
    );
    expect(closePromptCopy({ remote: 0, transfers: 2, editedFiles: 0, keptTransfers: 1, mode: "quit" }).body).toBe(
      "2\u00A0transfers are in progress. Quitting Crane keeps 1\u00A0transfer for next launch and cancels 1\u00A0other, removing its partial files.",
    );
  });

  test("closing the window never keeps transfers, whatever quit would keep", () => {
    expect(closePromptCopy({ remote: 0, transfers: 2, editedFiles: 0, keptTransfers: 2, mode: "close" })).toEqual(
      closePromptCopy({ remote: 0, transfers: 2, editedFiles: 0, mode: "close" }),
    );
  });

  test("edited files add a separate line and promise a recoverable copy", () => {
    expect(closePromptCopy({ remote: 0, transfers: 0, editedFiles: 1, mode: "close" })).toEqual({
      title: "Close the window?",
      body: "1\u00A0edited file hasn’t finished uploading. Closing the window keeps a copy you can recover.",
      confirm: "Close",
      destructive: false,
    });
    expect(closePromptCopy({ remote: 1, transfers: 1, editedFiles: 2, mode: "quit" })).toEqual({
      title: "Quit Crane?",
      body: "1\u00A0transfer is in progress and you’re connected to 1\u00A0server. Quitting Crane cancels the transfer and disconnects.",
      detail: "2\u00A0edited files haven’t finished uploading. Quitting Crane keeps copies you can recover.",
      confirm: "Quit",
      destructive: true,
    });
  });
});

describe("recoveredEditsMessage", () => {
  test("keeps each count and noun together with a non-breaking space", () => {
    expect(recoveredEditsMessage(1)).toBe("1\u00A0edited file was kept because it hadn’t finished uploading");
    expect(recoveredEditsMessage(3)).toBe("3\u00A0edited files were kept because they hadn’t finished uploading");
  });
});
