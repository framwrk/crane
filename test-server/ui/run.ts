import { type Case, localCases, settingsCases } from "./local";
import { ElectronUI, checkInterrupted, interrupt, protectHostState, removeRoot } from "./electron";
import { mkdir, mkdtemp } from "node:fs/promises";
import { Servers } from "./servers";
import { integrationCases } from "./integration";
import { join } from "node:path";

const mode = process.argv[2];
if (!["local", "integration", "native", "all"].includes(mode))
  throw new Error("Usage: bun run test-server/ui/run.ts local|integration|native|all");
const restoreHostState = protectHostState();
const root = await mkdtemp("/tmp/crane-ui-");
console.log(`UI fixtures: ${root} (${mode})`);

const updateFakeEnv =
  mode === "local" || mode === "all" ? { CRANE_TEST_UPDATE_FAKE: JSON.stringify({ result: "current", delayMs: 400 }) } : {};

const uis: ElectronUI[] = [];
const serverList: Servers[] = [];

function createUI(subroot: string, socket?: string, background = false): ElectronUI {
  const ui = new ElectronUI(
    subroot,
    {
      ...process.env,
      SSH_AUTH_SOCK: socket ?? join(subroot, "no-user-agent"),
      ...updateFakeEnv,
    },
    background,
  );
  uis.push(ui);
  return ui;
}

let cleanupPromise: Promise<void> | undefined;
function cleanup(): Promise<void> {
  return (cleanupPromise ??= (async () => {
    const results = await Promise.allSettled([...uis.map((u) => u.close()), ...serverList.map((s) => s.close())]);
    try {
      restoreHostState();
    } catch (error) {
      console.error(`Could not restore macOS preferences or remove the test Keychain key: ${error}`);
    }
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
let failedUI: ElectronUI | undefined;
let passed = 0;

const NATIVE_INTEGRATION_NAMES = new Set([
  "Add the active connection to Favorites from the pane header",
  "bookmarks: save an unsaved SFTP connection, reuse its pane, reconnect and survive a deleted favorite",
  "ftps: upload/download hashes, conflicts, empty/nested/Unicode and batch",
  "Go to Folder targets the pane that opened it",
  "Finder drop uploads to the SFTP pane and a folder row, and copies into the local pane",
  "two local panes: confirm replaces server, rule 8, sidebar clicks and two-server confirm",
  "compare folders: local to SFTP, FTP and FTPS copies only the reviewed rows",
  "compare folders: SFTP to FTP copies the reviewed rows, then Compare Again after a permission failure",
]);

const LANE2_FTP_NAME = "ftp: upload/download hashes, conflicts, empty/nested/Unicode and batch";

const LANE2_SFTP_NAMES = new Set([
  "SFTP trust reject/accept, wrong password correction, persistence, changed keys",
  "remote recursive sizes exclude directory metadata",
  "SFTP terminal toggles over the pane, survives hiding, rejects F5 and exits cleanly",
  "sftp: upload/download hashes, conflicts, empty/nested/Unicode and batch",
  "sftp: pause/resume, source mutation, cancel/retry, safe replacement and cleanup",
  "sftp: permission failure then successful retry; real server restart recovery",
  "sftp: per-item pause/resume/cancel leaves other items running",
  "SHA-256 read-back progress stays active before replacement",
  "disconnect and local-pane restoration discard pending remote listings",
  "two local panes: a connection replaces the right Local pane without a confirm",
  "two local panes: the confirm asks once while a server transfer is paused",
]);

async function runGroup(ui: ElectronUI, group: Case[], tag?: string): Promise<void> {
  for (const [name, run] of group) {
    checkInterrupted();
    const start = Date.now();
    try {
      await run(ui);
    } catch (error) {
      current = name;
      failedUI = ui;
      throw error;
    }
    const prefix = tag ? `[${tag}] ` : "";
    console.log(`PASS ${prefix}${name} (${((Date.now() - start) / 1000).toFixed(1)}s)`);
    passed++;
  }
}

try {
  if (mode === "all") {
    const slotBase = Math.floor(Math.random() * 118);
    const serversA = new Servers(join(root, "sA"), ["sftp", "ftp", "ftps"], slotBase);
    const serversB = new Servers(join(root, "sB"), ["sftp"], slotBase + 1);
    serverList.push(serversA, serversB);

    const [r0, r1, r2] = [join(root, "w0"), join(root, "w1"), join(root, "w2")];
    await Promise.all([mkdir(r0, { recursive: true }), mkdir(r1, { recursive: true }), mkdir(r2, { recursive: true })]);

    const ui0 = createUI(r0, serversA.socket, false);
    const ui1 = createUI(r1, serversA.socket, true);
    const ui2 = createUI(r2, serversB.socket, true);

    const serversAReady = serversA.start();
    const serversBReady = serversB.start();

    // Start all 3 Electron instances concurrently before any native desktop
    // interaction runs so background workers do not steal frontmost focus later.
    await Promise.all([ui1.start(), ui2.start(), ui0.start()]);

    const allLocal0 = localCases(r0);
    const allLocal1 = localCases(r1);
    const allLocal2 = localCases(r2);
    const allNative0 = settingsCases(r0);
    const allNative1 = settingsCases(r1);

    const lane2LocalName = "two local panes: Shift+Cmd+K, independent state, copy, move, live refresh and same folder";
    // Cases that drive native menus run on the frontmost lane.
    const usesNativeMenus = (name: string): boolean =>
      name.startsWith("two local panes:") ||
      name.startsWith("bookmarks:") ||
      name.startsWith("compare folders:") ||
      name.startsWith("transfer recovery:");
    const localNative = allLocal0.filter(([name]) => usesNativeMenus(name) && name !== lane2LocalName);
    const localLane2 = allLocal2.filter(([name]) => name === lane2LocalName);
    const localPure = allLocal1.filter(([name]) => !usesNativeMenus(name));
    const settingsNative = allNative0.filter(([name]) => name.startsWith("native Settings"));
    const settingsPure = allNative1.filter(([name]) => name.startsWith("settings:"));
    const tailNative = allNative0.filter(([name]) => name.startsWith("close window:") || name.startsWith("quit:"));
    const isRecovery = ([name]: Case): boolean => name.startsWith("transfer recovery:");
    const recoveryInt = integrationCases(r0, serversA).filter(isRecovery);

    let resolveLane1IntDone!: () => void;
    const lane1IntDone = new Promise<void>((r) => {
      resolveLane1IntDone = r;
    });
    let resolveLane2FtpDone!: () => void;
    const lane2FtpDone = new Promise<void>((r) => {
      resolveLane2FtpDone = r;
    });

    const lane0 = (async () => {
      await runGroup(ui0, localNative, "native");
      await runGroup(ui0, settingsNative, "native");
      await ui0.call("Runtime.evaluate", {
        expression:
          "window.crane.prefs.set({ showHiddenFiles: false, calculateFolderSizes: false, calculateRemoteFolderSizes: false, verifyCopiedFiles: false })",
        awaitPromise: true,
      });
      await serversAReady;
      const int0 = integrationCases(r0, serversA).filter(([name]) => NATIVE_INTEGRATION_NAMES.has(name));
      await runGroup(ui0, int0, "native");

      // Relaunch scenarios quit with ⌘Q and leave unrelated partial files on the shared
      // servers while they run, so they wait until lanes 1 & 2 are done with serversA.
      await Promise.all([lane1IntDone, lane2FtpDone]);
      await runGroup(ui0, recoveryInt, "native");

      // Overlap serversA teardown with close-window + quit.
      const serversAClosing = serversA.close();
      if (await ui0.read<boolean>("!!document.querySelector('[data-pane=\"right\"]')")) {
        await ui0.nativeAsync('keystroke "w" using command down');
        await ui0.wait("!document.querySelector('[data-pane=\"right\"]')", "single pane before close-window guard");
      }
      await ui0.call("Runtime.evaluate", {
        expression: `(async()=>{const jobs=await window.crane.transfer.snapshots();for(const j of jobs)if(!['completed','failed','canceled'].includes(j.state))await window.crane.transfer.cancel(j.id)})()`,
        awaitPromise: true,
      });
      await runGroup(ui0, tailNative, "native");
      await serversAClosing;
    })();

    const lane1 = (async () => {
      try {
        await runGroup(ui1, localPure, "cdp-a");
        await runGroup(ui1, settingsPure, "cdp-a");
        await serversAReady;
        const int1 = integrationCases(r1, serversA).filter(
          (entry) =>
            !NATIVE_INTEGRATION_NAMES.has(entry[0]) &&
            !LANE2_SFTP_NAMES.has(entry[0]) &&
            entry[0] !== LANE2_FTP_NAME &&
            !isRecovery(entry),
        );
        // Run favorite create last so its Electron restart happens after lane 0's early native menus.
        int1.sort(([a], [b]) => Number(a.startsWith("favorite create")) - Number(b.startsWith("favorite create")));
        await runGroup(ui1, int1, "cdp-a");
      } finally {
        resolveLane1IntDone();
      }
      await ui1.close();
    })();

    const lane2 = (async () => {
      try {
        await runGroup(ui2, localLane2, "cdp-b");
        await serversBReady;
        const int2 = integrationCases(r2, serversB).filter(([name]) => LANE2_SFTP_NAMES.has(name));
        await runGroup(ui2, int2, "cdp-b");
        const serversBClosing = serversB.close();
        await ui2.call("Runtime.evaluate", {
          expression: `(async()=>{const jobs=await window.crane.transfer.snapshots();for(const j of jobs)if(!['completed','failed','canceled'].includes(j.state))await window.crane.transfer.cancel(j.id)})()`,
          awaitPromise: true,
        });
        await serversAReady;
        const ftpCase = integrationCases(r2, serversA).filter(([name]) => name === LANE2_FTP_NAME);
        await runGroup(ui2, ftpCase, "cdp-b");
        await Promise.all([ui2.close(), serversBClosing]);
      } finally {
        resolveLane2FtpDone();
      }
    })();

    await Promise.all([lane0, lane1, lane2]);
    const total =
      localNative.length +
      localLane2.length +
      localPure.length +
      settingsNative.length +
      settingsPure.length +
      tailNative.length +
      recoveryInt.length +
      24;
    console.log(`all: ${passed}/${total} passed, 0 skipped`);
  } else {
    const needsServers = mode === "integration";
    const servers = needsServers ? new Servers(root) : undefined;
    if (servers) serverList.push(servers);
    const ui = createUI(root, servers?.socket, false);
    await Promise.all([servers?.start(), ui.start()]);
    if (servers) console.log(`Owned containers: ${[...servers.containers.values()].join(", ")}`);
    const cases =
      mode === "local" ? localCases(root) : mode === "native" ? settingsCases(root) : integrationCases(root, servers!);
    await runGroup(ui, cases);
    console.log(`${mode}: ${passed}/${cases.length} passed, 0 skipped`);
    if (mode === "local")
      console.log(
        "Not selected: integration and native suites (run test:ui:integration and test:ui:native). See docs/ui-regression.md for manual coverage.",
      );
  }
} catch (error) {
  for (const s of serverList) console.error(s.logs());
  const ui = failedUI ?? uis[0];
  if (ui) console.error(`Last interaction: ${ui.lastAction}`);
  console.error(`FAIL ${current} (${passed} earlier cases passed)`);
  let message = String(error);
  for (const s of serverList) message = message.split(s.password).join("[REDACTED]");
  console.error(message);
  if (ui) {
    await ui
      .diagnostics(
        current,
        serverList.map((s) => s.password),
      )
      .catch((e) => console.error(`Diagnostics unavailable: ${e}`));
  }
  process.exitCode = interruptedSignal === "SIGINT" ? 130 : interruptedSignal === "SIGTERM" ? 143 : 1;
} finally {
  await cleanup().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
