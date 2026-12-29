/**
 * Opens and closes every modal dialog through its store and checks
 * isModalOpen, the guard file shortcuts and Close Window run behind.
 */
import type { ComparisonDialogSide, PaneId } from "../src/renderer/src/store/pane.store";
import { readFileSync, readdirSync } from "node:fs";
import type { AgentPrompt } from "../src/shared/agent/agent.types";
import type { ConflictPrompt } from "../src/shared/transfer/transfer.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import assert from "node:assert/strict";
import { join } from "node:path";

let sendAgentPrompt!: (prompt: AgentPrompt) => void;
let closeAgentPrompt!: (requestId: string) => void;
let sendConflict!: (prompt: ConflictPrompt) => void;
const never = new Promise<never>(() => {});

globalThis.window = {
  crane: {
    agent: {
      onChange: () => {},
      onPrompt: (listener: typeof sendAgentPrompt) => (sendAgentPrompt = listener),
      onPromptClosed: (listener: typeof closeAgentPrompt) => (closeAgentPrompt = listener),
      onLibraryChanged: () => {},
      status: () => never,
      prompts: () => never,
      respond: async () => {},
    },
    transfer: {
      onUpdate: () => {},
      onConflict: (listener: typeof sendConflict) => (sendConflict = listener),
      snapshots: async () => [],
      resolveConflict: async () => {},
    },
    transferRecovery: { review: () => never, cancelReview: async () => {} },
  },
} as unknown as Window & typeof globalThis;

const { isModalOpen } = await import("../src/renderer/src/store/modal.store");
const pane = await import("../src/renderer/src/store/pane.store");
const agent = await import("../src/renderer/src/store/agent.store");
const transfer = await import("../src/renderer/src/store/transfer.store");
const recovery = await import("../src/renderer/src/store/transfer-recovery.store");
agent.initAgentEvents();
transfer.initTransferEvents();

const favorite: Favorite = {
  id: "fav-1",
  name: "Staging",
  protocol: "sftp",
  host: "files.example.test",
  port: 22,
  username: "crane",
  authMethod: "password",
  secretStored: false,
  colorLabel: "none",
  sortOrder: 0,
  createdAt: 1,
};
const agentPrompt = (requestId: string): AgentPrompt => ({
  kind: "approve",
  requestId,
  agentName: "claude-code",
  action: "Delete 2 items on Staging",
  details: [],
});
const conflict = (relPath: string): ConflictPrompt => ({
  jobId: "job-1",
  relPath,
  source: { size: 1, mtimeMs: 1 },
  dest: { size: 1, mtimeMs: 1 },
  remaining: 1,
});
const side = (paneId: PaneId): ComparisonDialogSide => ({ paneId, path: "/", ref: { kind: "local" }, name: "This Mac" });

interface DialogCase {
  open: () => void;
  close: () => void;
}

/** Keyed by the declaration each component passes to ModalDialog. */
const dialogs: Record<string, DialogCase> = {
  goToDialog: { open: () => pane.setGoToOpen(true), close: () => pane.setGoToOpen(false) },
  connectDialog: { open: () => pane.openQuickConnect(), close: () => pane.closeQuickConnect() },
  settingsDialog: { open: () => pane.setSettingsOpen(true), close: () => pane.setSettingsOpen(false) },
  whatsNewDialog: {
    open: () => pane.setWhatsNew({ version: "0.19.0", previousVersion: null }),
    close: () => pane.setWhatsNew(null),
  },
  favoriteDialog: { open: () => pane.setEditingFavorite(favorite), close: () => pane.setEditingFavorite(null) },
  bookmarkDialog: {
    open: () => pane.setBookmarkDialog({ mode: "edit", bookmarkId: "bookmark-1" }),
    close: () => pane.setBookmarkDialog(null),
  },
  comparisonDialog: {
    open: () => pane.setComparisonDialog({ left: side("left"), right: side("right"), initialSource: "left" }),
    close: () => pane.setComparisonDialog(null),
  },
  hostKeyDialog: {
    open: () =>
      pane.pushHostKeyPrompt({
        requestId: "key-1",
        host: "files.example.test",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprint: "SHA256:test",
        status: "new",
      }),
    close: () => pane.shiftHostKeyPrompt(),
  },
  confirmDeleteDialog: {
    open: () => pane.setConfirmDelete({ paneId: "right", names: ["a.txt"] }),
    close: () => pane.setConfirmDelete(null),
  },
  closeWindowDialog: {
    open: () => pane.setClosePrompt({ requestId: "close-1", mode: "close", remote: 1, transfers: 0, editedFiles: 0 }),
    close: () => pane.setClosePrompt(null),
  },
  replacePaneDialog: {
    open: () => pane.setReplacePanePrompt({ paneId: "right", sessionId: "s1", server: "Staging", source: "new" }),
    close: () => pane.setReplacePanePrompt(null),
  },
  conflictDialog: { open: () => sendConflict(conflict("a.txt")), close: () => transfer.answerConflict("skip", false) },
  recoveryDialog: { open: () => recovery.reviewInterrupted("job-1"), close: () => recovery.closeRecoveryDialog() },
  agentPromptDialog: {
    open: () => sendAgentPrompt(agentPrompt("ask-1")),
    close: () => agent.answerAgentPrompt("ask-1", { kind: "approve", approval: "deny" }),
  },
};

// The table covers every dialog the renderer can show.
const components = join(import.meta.dir, "../src/renderer/src/components");
const rendered = readdirSync(components, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".tsx"))
  .flatMap((file) => [...readFileSync(join(components, file), "utf8").matchAll(/<ModalDialog\s+dialog=\{(\w+)\}/g)])
  .map((match) => match[1]);
assert.deepEqual(rendered.sort(), Object.keys(dialogs).sort());

assert.equal(isModalOpen(), false, "nothing is open at launch");

for (const [name, dialog] of Object.entries(dialogs)) {
  dialog.open();
  assert.equal(isModalOpen(), true, `${name} blocks as soon as its state is set`);
  dialog.close();
  assert.equal(isModalOpen(), false, `${name} releases when it closes`);
}

// Two dialogs at once: closing either one leaves the other blocking.
const cases = Object.entries(dialogs);
for (const [firstName, first] of cases) {
  for (const [secondName, second] of cases) {
    if (firstName === secondName) continue;
    first.open();
    second.open();
    second.close();
    assert.equal(isModalOpen(), true, `${firstName} still blocks after ${secondName} closes`);
    first.close();
    assert.equal(isModalOpen(), false, `${firstName} and ${secondName} both released`);
  }
}

pane.setAddingFavorite(true);
assert.equal(isModalOpen(), true, "the add form is the Favorite dialog too");
pane.setAddingFavorite(false);
assert.equal(isModalOpen(), false);

// Queued prompts block until the last one is gone.
sendAgentPrompt(agentPrompt("ask-1"));
sendAgentPrompt(agentPrompt("ask-2"));
agent.answerAgentPrompt("ask-1", { kind: "approve", approval: "once" });
assert.equal(isModalOpen(), true, "the next agent request still blocks");
closeAgentPrompt("ask-2");
assert.equal(isModalOpen(), false, "a request main withdraws releases");

sendConflict(conflict("a.txt"));
sendConflict(conflict("b.txt"));
transfer.answerConflict("skip", false);
assert.equal(isModalOpen(), true, "the next conflict still blocks");
transfer.answerConflict("skip", true);
assert.equal(isModalOpen(), false);
