import { ElectronUI, protectHostState, removeRoot } from "./ui/electron";
import { localCases } from "./ui/local";
import { mkdtemp } from "node:fs/promises";
import { test } from "bun:test";

test.skipIf(process.platform !== "darwin" || process.env.CRANE_TEST_UI !== "1")(
  "real Electron local UI regressions (including rename focus and narrow filenames)",
  async () => {
    const restoreHostState = protectHostState();
    const root = await mkdtemp("/tmp/crane-ui-offline-");
    const ui = new ElectronUI(root);
    try {
      await ui.start();
      for (const [, run] of localCases(root)) await run(ui);
    } catch (error) {
      await ui.diagnostics("offline-ui");
      throw error;
    } finally {
      await ui.close();
      restoreHostState();
      await removeRoot(root);
    }
  },
  60000,
);
