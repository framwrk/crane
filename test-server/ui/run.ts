import { ElectronUI, checkInterrupted, interrupt, removeRoot } from "./electron";
import { localCases, settingsCases } from "./local";
import { Servers } from "./servers";
import { integrationCases } from "./integration";
import { join } from "node:path";
import { mkdtemp } from "node:fs/promises";

const mode = process.argv[2];
if (!["local", "integration", "native", "all"].includes(mode))
  throw new Error("Usage: bun run test-server/ui/run.ts local|integration|native|all");
const root = await mkdtemp("/tmp/crane-ui-");
console.log(`UI fixtures: ${root} (${mode})`);
const needsServers = mode === "integration" || mode === "all";
const servers = needsServers ? new Servers(root) : undefined;
const ui = new ElectronUI(root, {
  ...process.env,
  SSH_AUTH_SOCK: servers?.socket ?? join(root, "no-user-agent"),
  // Deterministic update answers for the local suite's update case; real
  // GitHub results would depend on the outside world. The 400 ms delay is
  // shorter than the store's 2 s manual-check hold, so the checking window
  // the case probes and measures comes from the hold, not the fake.
  ...(mode === "local" || mode === "all"
    ? { CRANE_TEST_UPDATE_FAKE: JSON.stringify({ result: "current", delayMs: 400 }) }
    : {}),
});
let cleanupPromise: Promise<void> | undefined;
function cleanup(): Promise<void> {
  return (cleanupPromise ??= (async () => {
    const results = await Promise.allSettled([ui.close(), servers?.close()]);
    const errors = results.filter((r) => r.status === "rejected");
    if (errors.length) throw new AggregateError(errors, `Cleanup failed; owned resources remain under ${root}`);
    await removeRoot(root);
  })());
}
let interruptedSignal: string | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    interruptedSignal = signal;
    interrupt(signal);
    console.error(`Interrupted by ${signal}; stopping at the next bounded operation and removing owned resources`);
  });
let current = "prerequisites";
let passed = 0;
try {
  if (mode === "all") {
    const serversReady = servers!.start();
    await ui.start();
    const local = localCases(root);
    const native = settingsCases(root);
    const tailNative = native.filter(([name]) => name.startsWith("close window:") || name.startsWith("quit:"));
    const preQuitNative = native.filter(([name]) => !name.startsWith("close window:") && !name.startsWith("quit:"));
    const runGroup = async (group: typeof local): Promise<void> => {
      for (const [name, run] of group) {
        checkInterrupted();
        current = name;
        const start = Date.now();
        await run(ui);
        console.log(`PASS ${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
        passed++;
      }
    };
    await runGroup(local);
    await runGroup(preQuitNative);
    // Restore clean prefs before integration cases so native persistence tests
    // do not leave SHA-256 verification or hidden files turned on.
    await ui.call("Runtime.evaluate", {
      expression:
        "window.crane.prefs.set({ showHiddenFiles: false, calculateFolderSizes: false, calculateRemoteFolderSizes: false, verifyCopiedFiles: false })",
      awaitPromise: true,
    });
    await serversReady;
    console.log(`Owned containers: ${[...servers!.containers.values()].join(", ")}`);
    const integration = integrationCases(root, servers!);
    await runGroup(integration);
    // Start tearing down Docker containers in the background while the final
    // close-window and quit-guard checks run.
    const serversClosing = servers!.close();
    // Collapse any second pane and cancel leftover transfers so the window-close
    // and quit guards see a single pane with exactly one paused job.
    if (await ui.read<boolean>("!!document.querySelector('[data-pane=\"right\"]')")) {
      ui.native('keystroke "w" using command down');
      await ui.wait("!document.querySelector('[data-pane=\"right\"]')", "single pane before close-window guard");
    }
    await ui.call("Runtime.evaluate", {
      expression: `(async()=>{const jobs=await window.crane.transfer.snapshots();for(const j of jobs)if(!['completed','failed','canceled'].includes(j.state))await window.crane.transfer.cancel(j.id)})()`,
      awaitPromise: true,
    });
    await runGroup(tailNative);
    await serversClosing;
    const total = local.length + native.length + integration.length;
    console.log(`all: ${passed}/${total} passed, 0 skipped`);
  } else {
    await Promise.all([servers?.start(), ui.start()]);
    if (servers) console.log(`Owned containers: ${[...servers.containers.values()].join(", ")}`);
    const cases =
      mode === "local" ? localCases(root) : mode === "native" ? settingsCases(root) : integrationCases(root, servers!);
    for (const [name, run] of cases) {
      checkInterrupted();
      current = name;
      const start = Date.now();
      await run(ui);
      console.log(`PASS ${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
      passed++;
    }
    console.log(`${mode}: ${passed}/${cases.length} passed, 0 skipped`);
    if (mode === "local")
      console.log(
        "Not selected: integration and native suites (run test:ui:integration and test:ui:native). See docs/ui-regression.md for manual coverage.",
      );
  }
} catch (error) {
  if (servers) console.error(servers.logs());
  console.error(`Last interaction: ${ui.lastAction}`);
  console.error(`FAIL ${current} (${passed} earlier cases passed)`);
  console.error(
    String(error)
      .split(servers?.password ?? "\u0000")
      .join("[REDACTED]"),
  );
  await ui.diagnostics(current, servers ? [servers.password] : []).catch((e) => console.error(`Diagnostics unavailable: ${e}`));
  process.exitCode = interruptedSignal === "SIGINT" ? 130 : interruptedSignal === "SIGTERM" ? 143 : 1;
} finally {
  await cleanup().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
