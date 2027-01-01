// Open and close Crane the way a user would. A .deb is installed first and removed
// afterwards, which changes the computer it runs on, so that only happens in CI.
// Needs a display; CI runs it under xvfb-run.
//
// Usage: bun scripts/smoke-linux.ts dist/crane-X.Y.Z.deb|dist/crane-X.Y.Z.AppImage [Crane flags...]
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const INSTALLED = "/usr/bin/crane";
const [file, ...flags] = process.argv.slice(2);
if (!file) throw new Error("usage: bun scripts/smoke-linux.ts <.deb or program> [Crane flags...]");
const deb = file.endsWith(".deb");
if (deb && !process.env.CI) {
  throw new Error("This installs Crane on this computer, so it only runs in CI. Pass the AppImage to try a built copy.");
}

interface Page {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const apt = (...args: string[]): void => {
  execFileSync("sudo", ["apt-get", "--yes", ...args], { stdio: "inherit" });
};

/** Waits for check to return something truthy, and returns it. */
async function until<T>(check: () => T | Promise<T>, seconds: number, failure: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(failure);
    await sleep(200);
  }
}

/** Runs an expression in Crane's window. */
async function evaluate(page: Page, expression: string): Promise<unknown> {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((open, fail) => {
    socket.onopen = () => open();
    socket.onerror = () => fail(new Error("Could not reach Crane's window."));
  });
  const reply = new Promise<unknown>((done) => {
    socket.onmessage = (event) => done(JSON.parse(event.data).result?.result?.value);
    // Closing the window ends the connection before it can answer.
    socket.onclose = () => done(undefined);
  });
  socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression } }));
  const value = await reply;
  socket.close();
  return value;
}

async function openAndClose(program: string): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), "crane-smoke-"));
  // An empty home folder would leave the file list with nothing to show.
  const home = join(userData, "home");
  mkdirSync(join(home, "Documents"), { recursive: true });
  // Its own process group, so a failure leaves no helper processes behind.
  const crane = spawn(program, [`--user-data-dir=${userData}`, "--remote-debugging-port=0", ...flags], {
    detached: true,
    env: { ...process.env, HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  let ended: string | null = null;
  for (const stream of [crane.stdout, crane.stderr]) stream.on("data", (chunk) => (log += chunk));
  crane.on("error", (error) => (ended = error.message));
  crane.on("exit", (code, signal) => (ended = `exit ${signal ?? code}`));
  const running = (): void => {
    if (ended) throw new Error(`Crane stopped too early (${ended}).`);
  };
  try {
    const port = await until(
      () => (running(), log.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]),
      60,
      "Crane did not start.",
    );
    const page = await until(
      async () => {
        running();
        const pages = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Page[];
        return pages.find((entry) => entry.type === "page" && entry.url.startsWith("file:"));
      },
      60,
      "Crane showed no window.",
    );
    // The file list shows that the window, the preload script and the main process work together.
    await until(
      () => (running(), evaluate(page, `document.querySelectorAll('[role="grid"] [role="row"]').length > 0`)),
      30,
      "Crane's window shows no files.",
    );
    await sleep(3000);
    running();
    console.log("Opened");
    // What the Close Window shortcut calls. The page's own window.close() would skip Crane's close handling.
    await evaluate(page, "window.crane.window.close()");
    await until(() => ended, 20, "Closing the window did not quit Crane.");
    if (ended !== "exit 0") throw new Error(`Crane ended with ${ended} after its window closed.`);
    console.log("Closed");
  } catch (error) {
    console.error(log.slice(-4000));
    throw error;
  } finally {
    const { pid } = crane;
    if (pid && !ended) {
      process.kill(-pid, "SIGTERM");
      await until(() => ended, 5, "").catch(() => process.kill(-pid, "SIGKILL"));
    }
    rmSync(userData, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (deb) {
  apt("install", resolve(file));
  console.log(`Installed at ${INSTALLED}`);
  await openAndClose(INSTALLED);
  apt("remove", "crane");
  if (existsSync(INSTALLED) || existsSync("/opt/Crane/crane")) throw new Error("Crane was not fully removed.");
  console.log("Removed");
} else {
  await openAndClose(resolve(file));
}
