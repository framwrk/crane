import {
  type Case,
  UNRELATED_PART,
  comparison,
  comparisonRow,
  copyComparison,
  interruptCrane,
  openComparison,
  partFiles,
  reviewAndResumeInterrupted,
} from "./local";
import { type ElectronUI, button, delay, field, grid, pane, row, runSwift, until, withDesktopFocus } from "./electron";
import { type Protocol, type Servers, protocols } from "./servers";
import { appendFile, chmod, mkdir, open, readFile, readdir, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";

// The status dot only exists in a remote header; a Local pane with two panes also has More.
const connected = (id = "right"): string => `!!${pane(id)}?.querySelector('[data-testid=pane-status-dot]')`;
const job = "[...document.querySelectorAll('#transfer-panel-jobs > [role=listitem]')].at(-1)";
const favorite = (name: string): string =>
  `[...document.querySelectorAll('aside[aria-label="Locations and connections"] button[draggable=true]')].find(e=>e.innerText.trim()===${JSON.stringify(name)})`;
const sidebarRow = (label: string): string =>
  `[...document.querySelectorAll('aside[aria-label="Locations and connections"] button')].find(e=>e.innerText.trim()===${JSON.stringify(label)})`;
export async function hash(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}
function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
async function tree(path: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(dir: string, prefix: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const name = `${prefix}${e.name}`;
      result[name] = e.isDirectory() ? "directory" : await hash(join(dir, e.name));
      if (e.isDirectory()) await walk(join(dir, e.name), `${name}/`);
    }
  }
  await walk(path, "");
  return result;
}

async function pressFocused(ui: ElectronUI, expression: string): Promise<void> {
  await ui.read(`(()=>{const e=${expression};e.focus();return document.activeElement===e})()`);
  await ui.call("Input.dispatchKeyEvent", {
    type: "keyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: "\r",
    unmodifiedText: "\r",
  });
  await ui.call("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });
}

const activeConns = new WeakMap<ElectronUI, Map<string, string>>();
function activeConn(ui: ElectronUI): Map<string, string> {
  let map = activeConns.get(ui);
  if (!map) {
    map = new Map<string, string>();
    activeConns.set(ui, map);
  }
  return map;
}
/** ⌘W disconnects the active remote pane; the left pane returns to the local disk. */
async function closeRemote(ui: ElectronUI, id: string): Promise<void> {
  activeConn(ui).delete(id);
  await withDesktopFocus(async () => {
    await ui.click(`${pane(id)}?.querySelector('div[title]')`);
    await ui.runNativeRaw('keystroke "w" using command down');
    const deadline = Date.now() + 150;
    while (Date.now() < deadline) {
      if (!(await ui.read<boolean>(connected(id)))) return;
      await delay(15);
    }
    if (await ui.read<boolean>(connected(id))) {
      await ui.click(`${pane(id)}?.querySelector('div[title]')`);
      await ui.runNativeRaw('keystroke "w" using command down');
    }
  });
}
async function disconnect(ui: ElectronUI, id = "right"): Promise<void> {
  activeConn(ui).delete(id);
  if (await ui.read(connected(id))) await closeRemote(ui, id);
  await ui.wait(`!(${connected(id)})`, "pane disconnected");
}
/** Click a dialog control by name without pointer coordinates. */
async function clickControl(ui: ElectronUI, label: string): Promise<void> {
  const clicked = await ui.read<boolean>(
    `(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.getBoundingClientRect().width&&(e.getAttribute('aria-label')===${JSON.stringify(label)}||e.innerText.trim()===${JSON.stringify(label)}));b?.click();return !!b})()`,
  );
  assert.equal(clicked, true, `dialog control "${label}" exists`);
}
/** Set a controlled input without pointer clicks, so a moving dialog cannot close itself. */
async function setField(ui: ElectronUI, label: string, value: string): Promise<void> {
  const input = field(label);
  await ui.read(
    `(()=>{const i=${input};if(!i)return false;const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;set.call(i,${JSON.stringify(value)});i.dispatchEvent(new Event('input',{bubbles:true}));return true})()`,
  );
  await ui.wait(`(${input})?.value===${JSON.stringify(value)}`, `${label} value`);
}
async function form(ui: ElectronUI, s: Servers, p: Protocol, auth = "password"): Promise<void> {
  await ui.wait("!!document.querySelector('[role=dialog] input[aria-label=Server]')");
  // The dialog's enter animation can keep the trigger's rect moving, which the
  // pointer-stability helper rejects; click it directly and wait for the options.
  const opened = await ui.read<boolean>(
    `(()=>{const b=[...document.querySelectorAll('button')].find(e=>e.getAttribute('aria-label')==="Connection protocol"||e.innerText.trim()==="Connection protocol");b?.click();return !!b})()`,
  );
  assert.equal(opened, true, "the protocol menu opens");
  await ui.wait("!!document.querySelector('[role=option]')", "protocol options");
  const picked = await ui.read<boolean>(`(()=>{const o=[...document.querySelectorAll('[role=option]')]
    .filter(e=>{const r=e.getBoundingClientRect();return r.width>0&&r.height>0&&getComputedStyle(e).visibility==='visible'&&e.innerText.trim()==='${p.toUpperCase()}'})
    .at(-1);o?.click();return !!o})()`);
  assert.equal(picked, true, `the ${p.toUpperCase()} option exists`);
  await setField(ui, "Server", "127.0.0.1");
  await setField(ui, "Port", String(s.ports.get(p)));
  await setField(ui, "Username", "crane");
  if (auth === "password") await setField(ui, "Password", s.password);
  else if (auth === "key") {
    await clickControl(ui, "Private Key");
    await setField(ui, "Private key", s.key);
  } else await clickControl(ui, "SSH Agent");
  await clickControl(ui, "Connection options");
  await setField(ui, "Remote path", s.remote(p));
  await setField(ui, "Concurrent transfers", "2");
}
async function finishConnect(ui: ElectronUI, id = "right"): Promise<void> {
  await ui.wait(`${connected(id)} && !document.querySelector('[role=dialog]')`, "connection complete", 25000);
  await ui.wait(`!!${grid(id)} && ${pane(id)}?.getAttribute('aria-busy')!=='true'`, "initial remote listing", 20000);
}
async function connect(
  ui: ElectronUI,
  s: Servers,
  p: Protocol,
  id = "right",
  auth = "password",
  saveFavorite = false,
): Promise<void> {
  const key = `${p}:${auth}${saveFavorite ? ":favorite" : ""}`;
  if (activeConn(ui).get(id) === key && (await ui.read(connected(id)))) {
    const target = s.remote(p);
    const current = await ui.read<string>(
      `[...(${pane(id)}?.querySelectorAll('nav[aria-label=Path] button')??[])].map(b=>b.innerText.trim()).join('/')`,
    );
    const expectedTail = target.split("/").filter(Boolean).at(-1) ?? "";
    const alreadyThere = expectedTail ? current.endsWith(expectedTail) : current === "/" || current === "";
    if (!alreadyThere) await ui.go(target, id);
    return;
  }
  await disconnect(ui, id);
  if (id === "left") {
    // ⌘K targets the active pane once the right pane is connected.
    assert.equal(await ui.read(connected("right")), true, "left connections need a connected right pane");
    await ui.click(grid("left"));
  }
  // A tall transfer panel can sit over the dialog's controls; collapse it first.
  const collapseTransfers = `document.querySelector('section[aria-label="Transfer queue"] [aria-label="Collapse transfers"]')`;
  if (await ui.read(`!!${collapseTransfers}`)) await ui.click(collapseTransfers);
  await ui.key("k", 4);
  await form(ui, s, p, auth);
  if (saveFavorite) await ui.click("document.querySelector('label[for=\"connect-add-favorite\"]')");
  if (p === "ftps")
    await ui.read(`document.querySelector('[role=checkbox][aria-label="Verify TLS certificate"]')?.click();true`);
  await clickControl(ui, "Connect");
  if (p === "sftp") {
    await ui.wait(`document.body.innerText.includes('Unknown Host') || ${connected(id)}`, "trust or connection", 20000);
    if (await ui.read("document.body.innerText.includes('Unknown Host')")) await ui.button("Trust");
  }
  await finishConnect(ui, id);
  activeConn(ui).set(id, key);
}
async function clear(ui: ElectronUI): Promise<void> {
  if (await ui.read(`!!(${button("Expand transfers")})`)) await ui.button("Expand transfers");
  const clearButton = `!!(${button("Clear")})`;
  const emptyQueue = "document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length===0";
  if (await ui.read(clearButton)) {
    await ui.button("Clear");
    try {
      await ui.wait(`!(${clearButton})`, "Clear button disappears", 3000);
    } catch {
      // Full-suite load can drop the click. The button remaining means the
      // finished jobs are still present, so retry the action once.
      if (!(await ui.read(emptyQueue)) && (await ui.read(clearButton))) {
        await ui.button("Clear");
        await ui.wait(`!(${clearButton})`, "Clear button disappears after retry", 3000);
      }
    }
  }
  await ui.wait(emptyQueue, "empty queue");
}
async function dropFinderPaths(ui: ElectronUI, x: number, y: number, files: string[]): Promise<void> {
  const data = { items: [], files, dragOperationsMask: 1 };
  for (const type of ["dragEnter", "dragOver", "drop"]) {
    await ui.call("Input.dispatchDragEvent", { type, x, y, data });
  }
}
async function jobCount(ui: ElectronUI): Promise<number> {
  return ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length");
}
async function dropJobsDone(ui: ElectronUI, before: number, timeout = 90000): Promise<void> {
  await ui.wait(
    `document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length > ${before}`,
    "drop enqueued a job",
    10000,
  );
  await ui.wait(
    `[...document.querySelectorAll('#transfer-panel-jobs > [role=listitem]')]
      .every((e) => !!e.querySelector('[aria-label="Remove transfer from list"]'))`,
    "drop jobs terminal",
    timeout,
  );
  const rows = await ui.read<string[]>(
    "[...document.querySelectorAll('#transfer-panel-jobs > [role=listitem]')].map((e) => e.innerText)",
  );
  for (const text of rows) assert.match(text, /Completed/, "drop job completed");
}

async function copy(ui: ElectronUI, name: string, id = "left"): Promise<void> {
  await clear(ui);
  await ui.select(name, id);
  await ui.key("F5");
  await ui.wait(`!!(${job})`, "transfer enqueued");
}
async function conflict(ui: ElectronUI, action: string): Promise<void> {
  await ui.wait("document.querySelector('[role=dialog]')?.innerText.includes('already exists')", "conflict prompt", 20000);
  await ui.button(action);
}
async function terminal(ui: ElectronUI, state = "Completed", timeout = 90000): Promise<void> {
  await ui.wait(`!!(${job})?.querySelector('[aria-label="Remove transfer from list"]')`, "terminal transfer", timeout);
  const text = await ui.read<string>(`(${job}).firstElementChild.innerText`);
  if (state === "Failed") {
    assert.equal(await ui.read(`!!(${job}).querySelector('[aria-label="Retry transfer"]')`), true);
    assert.doesNotMatch(text, /Completed|Canceled/);
    assert.match(text, /Permission denied|Access.*denied|Source changed|550/i);
  } else assert.match(text, new RegExp(state));
}
async function retry(ui: ElectronUI): Promise<void> {
  await ui.button("Retry transfer");
  await ui.wait(
    `!!document.querySelector('[role=dialog]') || !(${job}).querySelector('[aria-label="Retry transfer"]')`,
    "retry starts",
  );
  await conflict(ui, "Replace");
  await terminal(ui);
}
async function noStages(dir: string): Promise<void> {
  async function hasStage(path: string): Promise<boolean> {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.name.endsWith(".crane-part")) return true;
      if (entry.isDirectory() && (await hasStage(join(path, entry.name)))) return true;
    }
    return false;
  }
  await until(async () => !(await hasStage(dir)), "eventual staging cleanup", 15000);
}
async function setThrottle(ui: ElectronUI, mbps: number | null): Promise<void> {
  await ui.call("Runtime.evaluate", {
    expression:
      mbps === null
        ? "window.crane.prefs.set({ speedLimitEnabled: false })"
        : `window.crane.prefs.set({ speedLimitEnabled: true, speedLimitMBps: ${mbps} })`,
    awaitPromise: true,
  });
}
async function large(path: string, totalMiB = 2): Promise<void> {
  await writeFile(path, "");
  await truncate(path, totalMiB * 1024 * 1024);
  const file = await open(path, "r+");
  try {
    const offsets = totalMiB >= 2 ? [0, totalMiB - 1] : [0];
    for (const mib of new Set(offsets)) await file.write(randomBytes(1024 * 1024), 0, 1024 * 1024, mib * 1024 * 1024);
  } finally {
    await file.close();
  }
}
async function inFlight(ui: ElectronUI, dir: string): Promise<void> {
  await ui.wait(`!!(${job})?.querySelector('[aria-label="Pause transfer"]')`, "running transfer");
  await until(
    async () => {
      const names = (await readdir(dir)).filter((n) => n.endsWith(".crane-part"));
      return (await Promise.all(names.map((n) => stat(join(dir, n))))).some((s) => s.size > 0);
    },
    "real bytes in destination staging",
    20000,
  );
}
/** Scroll the sidebar to the Favorites section before targeting one of its rows. */
async function showFavorite(ui: ElectronUI, name: string, button = "left"): Promise<void> {
  await ui.wait(`!!(${favorite(name)})`, `favorite ${name} listed`);
  await ui.read(`(()=>{const e=${favorite(name)};e?.scrollIntoView({block:'center'});return true})()`);
  await delay(50);
  await ui.read(`(()=>{const e=${favorite(name)};e?.scrollIntoView({block:'center'});return true})()`);
  await ui.click(favorite(name), 1, 0, button);
}
async function nativeFavorite(ui: ElectronUI, name: string, action: string): Promise<void> {
  await withDesktopFocus(async () => {
    await ui.runNativeRaw("get name");
    await showFavorite(ui, name, "right");
    runSwift("test-server/ui/native-menu.swift", [String(ui.child!.pid), action], 30000);
  });
}
type RecoverySide = Protocol | "local";

/**
 * One relaunch scenario: copies a folder between favorites (or the local disk)
 * through the panes, ends Crane mid-file, relaunches with the same profile and
 * resumes from the Interrupted transfers list. Hashes and folder contents are
 * checked on disk, and partial files the job doesn't own must survive.
 */
async function recoveryRound(
  ui: ElectronUI,
  s: Servers,
  root: string,
  from: RecoverySide,
  to: RecoverySide,
  how: "quit" | "kill",
): Promise<void> {
  const tag = `${from}-${to}-${how}`;
  const folder = `recovery-${tag}`;
  const local = join(root, "recovery", tag);
  const srcRoot = from === "local" ? join(local, "source") : s.path(from);
  const destRoot = to === "local" ? join(local, "dest") : s.path(to);
  const src = join(srcRoot, folder);
  const dest = join(destRoot, folder);
  const others = join(destRoot, `other-${tag}`);
  const unrelated = [join(destRoot, UNRELATED_PART), join(others, UNRELATED_PART)];
  await mkdir(src, { recursive: true });
  await mkdir(others, { recursive: true });
  await writeFile(join(src, "one.txt"), randomBytes(4096));
  await large(join(src, "big.bin"), 8);
  for (const part of unrelated) await writeFile(part, `not ours: ${part}`);
  const favoritesBefore = new Set(
    ((
      await ui.call("Runtime.evaluate", {
        expression: "window.crane.favorites.list().then(f=>f.map(x=>x.id))",
        awaitPromise: true,
        returnByValue: true,
      })
    ).result?.value ?? []) as string[],
  );
  try {
    // Fresh panes: the left one local at the local side, servers saved as favorites.
    if (await ui.read(connected("left"))) await disconnect(ui, "left");
    await disconnect(ui, "right");
    await ui.go(from === "local" ? srcRoot : destRoot);
    if (from === "local") await connect(ui, s, to as Protocol, "right", "password", true);
    else if (to === "local") await connect(ui, s, from, "right", "password", true);
    else {
      await connect(ui, s, to, "right", "password", true);
      await connect(ui, s, from, "left", "password", true);
    }
    await setThrottle(ui, 1);
    await copy(ui, folder, from !== "local" && to === "local" ? "right" : "left");
    await until(
      async () => {
        const names = await readdir(dest).catch(() => [] as string[]);
        if (!names.includes("one.txt")) return false;
        const parts = names.filter((n) => n.endsWith(".crane-part"));
        return (await Promise.all(parts.map((n) => stat(join(dest, n))))).some((st) => st.size > 0);
      },
      `${tag}: one.txt copied and big.bin staging`,
      30000,
    );
    await interruptCrane(ui, how);
    activeConn(ui).clear();

    const stale = await partFiles(dest);
    if (how === "quit") assert.deepEqual(stale, [], `${tag}: quitting removes the job's own partial files`);
    else assert.ok(stale.length >= 1, `${tag}: the forced kill left the job's partial file`);
    for (const part of unrelated) assert.equal(await readFile(part, "utf8"), `not ours: ${part}`, `${tag}: ${part} kept`);

    await ui.start();
    await setThrottle(ui, null);
    await reviewAndResumeInterrupted(ui, { title: folder, files: 2, staleParts: stale.length });

    assert.deepEqual((await readdir(dest)).sort(), ["big.bin", "one.txt"], `${tag}: destination folder contents`);
    for (const name of ["one.txt", "big.bin"])
      assert.equal(await hash(join(dest, name)), await hash(join(src, name)), `${tag}: ${name} hash`);
    assert.deepEqual(await partFiles(src), [], `${tag}: no partial files at the source`);
    for (const part of unrelated) assert.equal(await readFile(part, "utf8"), `not ours: ${part}`, `${tag}: ${part} kept`);
  } finally {
    await setThrottle(ui, null).catch(() => undefined);
    await ui
      .call("Runtime.evaluate", {
        expression: `window.crane.favorites.list().then(async f=>{for(const x of f)if(!${JSON.stringify([...favoritesBefore])}.includes(x.id))await window.crane.favorites.remove(x.id)})`,
        awaitPromise: true,
      })
      .catch(() => undefined);
    // Leave no partial files behind for other cases' staging checks on the shared servers.
    for (const path of [...unrelated, others, src, dest])
      await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function integrationCases(root: string, s: Servers): Case[] {
  const source = join(root, "source");
  const download = join(root, "download");
  mkdirSync(source, { recursive: true });
  mkdirSync(download, { recursive: true });
  const cases: Case[] = [
    [
      "SFTP trust reject/accept, wrong password correction, persistence, changed keys",
      async (ui) => {
        await ui.go(source);
        await ui.key("k", 4);
        await form(ui, s, "sftp");
        await ui.button("Connect");
        await ui.wait("document.body.innerText.includes('Unknown Host')");
        await ui.button("Cancel", "[...document.querySelectorAll('[role=dialog]')].at(-1)");
        await ui.wait("!!document.querySelector('[role=dialog] [role=alert]')");
        assert.equal(await ui.read(connected()), false);
        await ui.button("Connect");
        await ui.wait("document.body.innerText.includes('Unknown Host')");
        await ui.button("Trust");
        await finishConnect(ui);
        await disconnect(ui);
        await ui.key("k", 4);
        await form(ui, s, "sftp");
        await ui.fill(field("Password"), "incorrect synthetic password");
        await ui.button("Connect");
        await ui.wait("!!document.querySelector('[role=dialog] [role=alert]')", "authentication rejected", 20000);
        assert.equal(await ui.read(connected()), false);
        await ui.fill(field("Password"), s.password);
        await ui.button("Connect");
        await finishConnect(ui);
        await disconnect(ui);
        await s.rotateHostKey();
        await ui.key("k", 4);
        await form(ui, s, "sftp");
        await ui.button("Connect");
        await ui.wait("document.body.innerText.includes('Host Key Changed')");
        await ui.button("Cancel", "[...document.querySelectorAll('[role=dialog]')].at(-1)");
        await ui.wait("!!document.querySelector('[role=dialog] [role=alert]')");
        assert.equal(await ui.read(connected()), false);
        await ui.button("Connect");
        await ui.wait("document.body.innerText.includes('Host Key Changed')");
        await ui.button("Trust New Key");
        await finishConnect(ui);
      },
    ],
    [
      "private-key and isolated-agent authentication; FTPS reject and explicit override",
      async (ui) => {
        await connect(ui, s, "sftp", "right", "key");
        await connect(ui, s, "sftp", "right", "agent");
        await disconnect(ui);
        await ui.key("k", 4);
        await form(ui, s, "ftps");
        assert.equal(
          await ui.read<string>(
            "document.querySelector('[role=checkbox][aria-label=\"Verify TLS certificate\"]').getAttribute('aria-checked')",
          ),
          "true",
        );
        await ui.button("Connect");
        await ui.wait("!!document.querySelector('[role=dialog] [role=alert]')", "untrusted certificate rejected", 20000);
        assert.equal(await ui.read(connected()), false);
        await ui.click("document.querySelector('[role=checkbox][aria-label=\"Verify TLS certificate\"]')");
        await ui.button("Connect");
        await finishConnect(ui);
      },
    ],
    [
      "favorite create, native edit, encrypted storage, restart reconnect and delete",
      async (ui) => {
        await disconnect(ui);
        await ui.key("k", 4);
        await form(ui, s, "sftp");
        await ui.click("document.querySelector('label[for=\"connect-add-favorite\"]')");
        await ui.button("Connect");
        await ui.wait(`document.body.innerText.includes('Unknown Host') || ${connected()}`, "trust or connection", 20000);
        if (await ui.read("document.body.innerText.includes('Unknown Host')")) await ui.button("Trust");
        await finishConnect(ui);
        const initial = "crane@127.0.0.1";
        await ui.wait(`!!(${favorite(initial)})`);
        const dialog = "[...document.querySelectorAll('[role=dialog]')].at(-1)";
        const popup = "document.querySelector('[aria-label=\"Custom label color\"]')";
        const hex = "document.querySelector('[aria-label=\"Hex color code\"]')";
        const dotColor = (color: string): string =>
          `[...(${favorite("Owned UI favorite")}).querySelectorAll('span')].some(s => s.getAttribute('aria-hidden') === 'true' && getComputedStyle(s).backgroundColor === ${JSON.stringify(color)})`;

        // Rename and pick a custom label color in one Edit dialog, then check both places it shows.
        await nativeFavorite(ui, initial, "Edit…");
        await ui.wait(`${dialog}?.innerText.includes('Edit Favorite')`, "edit favorite form");
        await ui.fill(field("Name"), "Owned UI favorite");
        await ui.click(`document.querySelector('[role=dialog] button[aria-label^="Label custom"]')`);
        await ui.wait(`!!(${popup})`, "custom picker opens");
        await ui.click(hex);
        await ui.key("a", 4, ["selectAll"]);
        await ui.call("Input.insertText", { text: "3fa7c2" });
        await ui.key("Escape");
        await ui.wait(`!(${popup})`, "picker closes keeping the colour");
        await ui.button("Save", dialog);
        await ui.wait("!document.querySelector('[role=dialog]')", "edit dialog closed");
        await ui.wait(`!!(${favorite("Owned UI favorite")})`);
        await until(async () => ui.read<boolean>(dotColor("rgb(63, 167, 194)")), "sidebar dot shows the custom colour");

        const secrets = await readdir(join(ui.profile, "secrets"));
        assert.equal(secrets.length, 1);
        assert.equal((await stat(join(ui.profile, "secrets", secrets[0]))).mode & 0o777, 0o600);
        for (const name of (await readdir(ui.profile)).filter((n) => n.startsWith("crane.db")))
          assert.equal((await readFile(join(ui.profile, name))).includes(Buffer.from(s.password)), false);
        assert.equal((await readFile(join(ui.profile, "secrets", secrets[0]))).includes(Buffer.from(s.password)), false);
        await ui.close();
        activeConn(ui).clear();
        await ui.start();
        await showFavorite(ui, "Owned UI favorite");
        await finishConnect(ui);
        await disconnect(ui);
        await nativeFavorite(ui, "Owned UI favorite", "Delete");
        await ui.wait(`!(${favorite("Owned UI favorite")})`);
        await until(async () => (await readdir(join(ui.profile, "secrets"))).length === 0, "favorite secret deleted");
      },
    ],
    [
      "Settings favorites: test connection before saving, reject bad credentials",
      async (ui) => {
        await disconnect(ui);
        const dialog = "[...document.querySelectorAll('[role=dialog]')].at(-1)";
        async function openAdd(): Promise<void> {
          await ui.button("Add Favorite…", dialog);
          await ui.wait(`${dialog}.innerText.includes('Add Favorite') && !!(${field("Server")})`, "add favorite form");
        }
        async function submit(name: string, password: string): Promise<void> {
          await ui.fill(field("Name"), name);
          await ui.fill(field("Server"), "127.0.0.1");
          await ui.fill(field("Port"), String(s.ports.get("sftp")));
          await ui.fill(field("Username"), "crane");
          await ui.fill(field("Password"), password);
          await ui.button("Save", dialog);
        }
        await ui.button("Settings");
        await ui.wait("!!document.querySelector('[role=dialog]')", "settings open");
        await ui.button("Favorites", dialog);
        await ui.wait(`${dialog}.innerText.includes('Add Favorite…')`, "favorites tab");

        await openAdd();
        await submit("Settings Favorite", s.password);
        await ui.wait(
          `document.body.innerText.includes('Unknown Host') || ${dialog}.innerText.includes('Saved connections')`,
          "trust or save",
          20000,
        );
        if (await ui.read("document.body.innerText.includes('Unknown Host')")) await ui.button("Trust");
        await ui.wait(
          `${dialog}.innerText.includes('Saved connections') && ${dialog}.innerText.includes('Settings Favorite')`,
          "favorite saved into the tab",
        );
        assert.equal(await ui.read(connected()), false, "saving did not connect a pane");

        await ui.button("Edit Settings Favorite", dialog);
        await ui.wait(`${dialog}?.innerText.includes('Edit Favorite')`, "edit favorite form");
        await ui.key("Escape");
        await ui.wait(`${dialog}?.innerText.includes('Saved connections')`, "back in the favorites tab");

        await openAdd();
        await submit("Rejected Favorite", "incorrect synthetic password");
        await ui.wait(
          `document.querySelectorAll('[role=dialog] [role=alert]').length > 0`,
          "authentication rejected before save",
          20000,
        );
        assert.match(
          await ui.read<string>(`[...document.querySelectorAll('[role=dialog] [role=alert]')].at(-1)?.innerText`),
          /The connection isn't reachable/,
        );
        assert.equal(await ui.read(`!!(${favorite("Rejected Favorite")})`), false, "failed test did not save");
        await ui.wait(`!!(${button("Save Anyway", dialog)})`, "save anyway offered");

        await ui.button("Save Anyway", dialog);
        await ui.wait(
          `${dialog}.innerText.includes('Saved connections') && ${dialog}.innerText.includes('Rejected Favorite')`,
          "save anyway persisted the favorite",
        );

        for (const name of ["Settings Favorite", "Rejected Favorite"]) {
          await ui.button(`Delete ${name}`, dialog);
          await ui.click(`[...${dialog}.querySelectorAll('button')].find(e => e.innerText.trim() === 'Delete')`);
          await ui.wait(`!(${favorite(name)})`, `${name} deleted`);
        }
        await ui.key("Escape");
        await ui.wait("!document.querySelector('[role=dialog]')", "settings closed");
      },
    ],
    [
      "Add the active connection to Favorites from the pane header",
      async (ui) => {
        const name = "crane@127.0.0.1";
        // The right pane is not mounted until the connection succeeds, so a
        // missing pane means no star; a mounted pane must not show one early.
        const starIn = (id = "right"): string => `${pane(id)}?.querySelector('[aria-label="Add to Favorites"]')`;
        const rows = "document.querySelectorAll('aside[aria-label=\"Locations and connections\"] button[draggable=true]')";
        // The dot is the theme's --success colour, which differs between light and dark mode.
        const successColor = `(()=>{const p=document.createElement('span');p.style.backgroundColor='var(--success)';document.body.append(p);const c=getComputedStyle(p).backgroundColor;p.remove();return c})()`;
        const connectedMarker = `[...((${favorite(name)})?.querySelectorAll('span[aria-hidden="true"]') ?? [])].some(s=>getComputedStyle(s).backgroundColor===${successColor})`;
        const secretsDir = join(ui.profile, "secrets");
        const secretCount = async (): Promise<number> => {
          try {
            return (await readdir(secretsDir)).length;
          } catch {
            return 0;
          }
        };

        await disconnect(ui);
        await ui.key("k", 4);
        await form(ui, s, "sftp");
        await ui.button("Connect");
        assert.equal(await ui.read(`!!(${starIn()})`), false, "no star while connecting");
        await ui.wait(`document.body.innerText.includes('Unknown Host') || ${connected()}`, "trust or connection", 20000);
        if (await ui.read("document.body.innerText.includes('Unknown Host')")) await ui.button("Trust");
        await finishConnect(ui);

        await ui.wait(`!!(${starIn()})`, "star on the connected pane");
        assert.equal(
          await ui.read(`!!document.querySelector('[data-pane="left"] [aria-label="Add to Favorites"]')`),
          false,
          "the local pane has no star",
        );

        // Two clicks in one script tick: at most one Favorite.
        const before = await secretCount();
        await ui.read(`(()=>{const b=${starIn()};b.click();b.click();return true})()`);
        await ui.wait(`!!(${favorite(name)}) && !(${starIn()})`, "one save hides the star");
        assert.equal(
          await ui.read(`[...(${rows})].filter(e=>e.innerText.trim()===${JSON.stringify(name)}).length`),
          1,
          "double click created exactly one Favorite",
        );
        assert.equal(await ui.read(`(${rows})[0].innerText.trim()`), name, "the new Favorite is at the top of the list");
        await until(async () => ui.read<boolean>(connectedMarker), "the new Favorite is marked connected");
        assert.equal(
          await ui.read(`document.body.innerText.includes(${JSON.stringify(`Added “${name}” to Favorites`)})`),
          true,
          "toast names the new Favorite",
        );
        assert.equal(await secretCount(), before + 1, "one encrypted secret stored");
        for (const file of (await readdir(ui.profile)).filter((n) => n.startsWith("crane.db")))
          assert.equal((await readFile(join(ui.profile, file))).includes(Buffer.from(s.password)), false);

        // Deleting the matching Favorite while connected brings the star back.
        await nativeFavorite(ui, name, "Delete");
        await ui.wait(`!(${favorite(name)})`, "Favorite deleted");
        await ui.wait(`!!(${starIn()})`, "star returns after delete");

        // A keyboard save must not drop focus when the star unmounts.
        await pressFocused(ui, starIn());
        await ui.wait(`!(${starIn()})`, "keyboard save hides the star");
        await ui.wait(
          `document.activeElement === ${pane("right")}?.querySelector('[aria-label="More"]')`,
          "focus moves to More after a keyboard save",
        );
        await nativeFavorite(ui, name, "Delete");
        await ui.wait(`!(${favorite(name)})`, "keyboard-saved Favorite deleted");
        activeConn(ui).set("right", "sftp:password");
        assert.equal((await secretCount()) >= before, true, "no unrelated secret count change");
      },
    ],
    [
      "bookmarks: save an unsaved SFTP connection, reuse its pane, reconnect and survive a deleted favorite",
      async (ui) => {
        const name = "crane@127.0.0.1";
        const folder = "bookmarked";
        await mkdir(join(s.path("sftp"), folder, "inner"), { recursive: true });
        await writeFile(join(s.path("sftp"), folder, "bookmark-marker.txt"), "remote");
        const add = `document.querySelector('aside [aria-label="Bookmark This Folder…"]')`;
        const mark = `[...document.querySelectorAll('aside [data-bookmark-id]')].find(e=>e.getAttribute('aria-label').startsWith(${JSON.stringify(`${folder},`)}))`;
        const dialogOpen = "!!document.querySelector('[role=dialog]')";
        const dialogText = "document.querySelector('[role=dialog]')?.innerText ?? ''";
        const marker = `!!(${row("bookmark-marker.txt", "right")})`;
        const nativeBookmark = async (action: string): Promise<void> => {
          await withDesktopFocus(async () => {
            await ui.runNativeRaw("get name");
            await ui.read(`(()=>{(${mark})?.scrollIntoView({block:'center'});return true})()`);
            // native-menu.swift only knows file and favorite menus; pane-menu.swift presses any named item.
            const point = await ui.read<{ x: number; y: number }>(
              `(()=>{const r=(${mark}).getBoundingClientRect();return {x:window.screenX+r.x+r.width/2,y:window.screenY+r.y+r.height/2}})()`,
            );
            runSwift("test-server/ui/warp-pointer.swift", [String(point.x), String(point.y)], 60000);
            await ui.click(mark, 1, 0, "right");
            let lastError: unknown;
            for (let attempt = 0; attempt < 8; attempt++) {
              await delay(100);
              try {
                runSwift("test-server/ui/pane-menu.swift", [String(ui.child!.pid), action], 30000);
                return;
              } catch (error) {
                lastError = error;
              }
            }
            throw lastError;
          });
        };

        assert.equal(await ui.read(`!!(${favorite(name)})`), false, "starts without a matching favorite");
        await connect(ui, s, "sftp");
        await ui.go(`${s.remote("sftp")}/${folder}`, "right");
        await ui.wait(marker, "remote folder listed");
        await ui.click(grid("right"));

        // An unsaved session is added to Favorites first; the dialog says so and names the endpoint.
        await pressFocused(ui, add);
        await ui.wait(`${dialogOpen} && (${dialogText}).includes('Bookmark This Folder')`, "bookmark dialog");
        const text = await ui.read<string>(dialogText);
        assert.ok(text.includes(`SFTP crane@127.0.0.1:${s.ports.get("sftp")}`), "the dialog names the endpoint");
        assert.ok(text.includes("added to Favorites first"), "the dialog explains the favorite save");
        assert.ok(!text.includes(s.password), "the dialog shows no secret");
        await clickControl(ui, "Add to Favorites and Bookmark");
        await ui.wait(`!(${dialogOpen}) && !!(${mark}) && !!(${favorite(name)})`, "favorite and bookmark created", 15000);
        assert.equal(await ui.read(`(${mark}).getAttribute('aria-label')`), `${folder}, ${name}`);
        assert.equal(await ui.read(`(${mark}).getAttribute('aria-current')`), "location");

        // Opening it while connected reuses the same session in the same pane.
        await ui.go(s.remote("sftp"), "right");
        await ui.wait(`!(${marker})`, "left the bookmarked folder");
        await pressFocused(ui, mark);
        await ui.wait(marker, "bookmark reopened the folder in the connected pane");
        assert.equal(await ui.read(connected()), true, "the session stayed connected");

        // After disconnecting, it connects through the favorite and lands in the folder.
        await disconnect(ui);
        await pressFocused(ui, mark);
        await ui.wait(`${connected()} && ${marker}`, "bookmark reconnected into its folder", 25000);
        activeConn(ui).set("right", "sftp:password");

        // Deleting the favorite keeps the bookmark, marked unavailable with its saved endpoint.
        await nativeFavorite(ui, name, "Delete");
        await ui.wait(`!(${favorite(name)})`, "favorite deleted");
        await ui.wait(
          `(${mark}).getAttribute('aria-label')===${JSON.stringify(`${folder}, SFTP crane@127.0.0.1:${s.ports.get("sftp")}`)}`,
          "bookmark names the saved endpoint",
        );
        assert.ok((await ui.read<string>(`(${mark}).title`)).includes("Reassign or remove"), "row explains the problem");

        await nativeBookmark("Remove Bookmark");
        await ui.wait(`!(${mark})`, "bookmark removed");
        assert.equal(await readFile(join(s.path("sftp"), folder, "bookmark-marker.txt"), "utf8"), "remote");
      },
    ],
    [
      "remote recursive sizes exclude directory metadata",
      async (ui) => {
        await connect(ui, s, "sftp");
        await ui.call("Runtime.evaluate", {
          expression: "window.crane.prefs.set({ calculateFolderSizes: true, calculateRemoteFolderSizes: true })",
          awaitPromise: true,
        });
        await writeFile(join(source, "narrow.txt"), "narrow");
        await ui.go(source);
        await ui.select("sized", "right");
        await ui.key("i", 4);
        await ui.wait(
          "document.querySelector('[aria-label=\"Close inspector\"]').closest('aside').innerText.includes('14 bytes')",
          "remote 14 bytes",
        );
        await ui.button("Close inspector");
      },
    ],
    [
      "SFTP terminal toggles over the pane, survives hiding, rejects F5 and exits cleanly",
      async (ui) => {
        await connect(ui, s, "sftp");
        await ui.button("Open Terminal", pane("right"));
        await ui.wait(`!!${pane("right")}.querySelector('.xterm')`, "terminal surface");
        await ui.wait(`${pane("right")}.querySelector('.xterm-rows')?.innerText.trim().length>0`, "shell prompt", 20000);
        await ui.wait("document.activeElement?.classList.contains('xterm-helper-textarea')", "terminal focus");
        await ui.call("Input.insertText", { text: "echo ui-ok" });
        await ui.key("Enter");
        await ui.wait(`${pane("right")}.querySelector('.xterm-rows')?.innerText.includes('ui-ok')`, "command output");

        await ui.button("Show Files", pane("right"));
        await ui.wait(`${pane("right")}.querySelector('[role=grid]').getBoundingClientRect().height>0`, "file list returns");
        // ⌃` is a native File-menu accelerator; deliver it as a desktop keystroke.
        await ui.nativeAsync('keystroke "`" using control down');
        await ui.wait(
          `!${pane("right")}.querySelector('[role=grid]').getBoundingClientRect().height && ${pane("right")}.querySelector('.xterm-rows')?.innerText.includes('ui-ok')`,
          "terminal returns with scrollback",
        );

        await clear(ui);
        const name = "terminal-f5.txt";
        await writeFile(join(source, name), "no transfer");
        await ui.go(source);
        await ui.select(name);
        await ui.key("F5");
        const deadline = Date.now() + 250;
        await until(
          async () => {
            assert.equal(
              await ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length"),
              0,
              "F5 enqueued a transfer into the terminal pane",
            );
            return Date.now() >= deadline;
          },
          "no transfer while the destination shows a terminal",
          3000,
        );
        // Also verify Finder drop onto a terminal-view pane is refused silently while the shell is already open.
        const termCenter = await ui.read<{ x: number; y: number }>(
          `(() => { const r = ${pane("right")}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
        );
        await dropFinderPaths(ui, termCenter.x, termCenter.y, [join(source, name)]);
        await delay(150);
        assert.equal(
          await ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length"),
          0,
          "Finder drop onto a terminal-view pane enqueued a transfer",
        );
        assert.equal(
          await ui.read("document.body.innerText.includes('Only files and folders from Finder')"),
          false,
          "Finder drop onto a terminal-view pane showed a toast",
        );

        await ui.click(`${pane("right")}.querySelector('.xterm')`);
        await ui.call("Input.insertText", { text: "exit" });
        await ui.key("Enter");
        await ui.wait("document.body.innerText.includes('Terminal session on 127.0.0.1 ended')", "ended toast", 15000);
        await ui.wait(
          `${pane("right")}.querySelector('[role=grid]').getBoundingClientRect().height>0`,
          "files after shell exit",
        );
      },
    ],
  ];
  for (const p of protocols) {
    const remote = s.path(p);
    cases.push([
      `${p}: upload/download hashes, conflicts, empty/nested/Unicode and batch`,
      async (ui) => {
        await connect(ui, s, p);
        await ui.go(source);
        const name = `roundtrip-${p}.txt`;
        await writeFile(join(source, name), `original ${p}`);
        await ui.button("Refresh");
        await copy(ui, name);
        await terminal(ui);
        assert.equal(await hash(join(remote, name)), await hash(join(source, name)));
        if (p !== "sftp") {
          await noStages(remote);
          return;
        }
        const target = join(download, p);
        await mkdir(target);
        await ui.go(target);
        await copy(ui, name, "right");
        await terminal(ui);
        assert.equal(await hash(join(target, name)), await hash(join(source, name)));
        await ui.go(source);
        await writeFile(join(source, name), `replacement ${p}`);
        await copy(ui, name);
        await conflict(ui, "Skip");
        await terminal(ui);
        assert.equal(await readFile(join(remote, name), "utf8"), `original ${p}`);
        await copy(ui, name);
        await conflict(ui, "Replace");
        await terminal(ui);
        assert.equal(await hash(join(remote, name)), await hash(join(source, name)));
        await writeFile(join(source, name), `both ${p}`);
        await copy(ui, name);
        await conflict(ui, "Keep Both");
        await terminal(ui);
        assert.equal(await readFile(join(remote, name), "utf8"), `replacement ${p}`);
        assert.equal(await hash(join(remote, `roundtrip-${p} (2).txt`)), await hash(join(source, name)));
        const batch = join(source, `batch-${p}`);
        await mkdir(join(batch, "nested", "empty"), { recursive: true });
        await writeFile(join(batch, "empty"), "");
        await writeFile(join(batch, "quote' space ü.txt"), "unicode\n");
        await writeFile(join(batch, "nested", "child"), "child\n");
        await Promise.all(Array.from({ length: 5 }, (_, i) => writeFile(join(batch, `item${i}.txt`), `item ${i}`)));
        await ui.go(batch);
        await clear(ui);
        await ui.key("a", 4);
        await ui.key("F5");
        await terminal(ui);
        const expected = await tree(batch);
        const actual = await tree(remote);
        for (const [path, value] of Object.entries(expected)) assert.equal(actual[path], value, `${p}: ${path}`);
        await noStages(remote);
      },
    ]);
    if (p !== "sftp") continue;
    cases.push([
      `${p}: pause/resume, source mutation, cancel/retry, safe replacement and cleanup`,
      async (ui) => {
        await connect(ui, s, p);
        await ui.go(source);
        const name = `controls-${p}.bin`;
        const local = join(source, name);
        const dest = join(remote, name);
        await large(local);
        await writeFile(dest, "original destination");
        await chmod(dest, 0o666);
        await ui.button("Refresh");
        try {
          await setThrottle(ui, 1);
          await copy(ui, name);
          await conflict(ui, "Replace");
          await inFlight(ui, remote);
          await ui.button("Pause transfer");
          await ui.wait(`!!(${button("Resume transfer")})`, "paused");
          assert.equal(await readFile(dest, "utf8"), "original destination");
          const progress = await ui.read<number[]>(
            "[...document.querySelectorAll('[role=progressbar]')].map(e=>Number(e.getAttribute('aria-valuenow')))",
          );
          assert.ok(progress.length && progress.every((n) => n >= 0 && n <= 100));
          await setThrottle(ui, null);
          await appendFile(local, "changed source");
          await ui.button("Resume transfer");
          await terminal(ui, "Failed");
          assert.match(await ui.read<string>(`(${job}).innerText`), /Source changed/);
          assert.equal(await readFile(dest, "utf8"), "original destination");
          await noStages(remote);
          await retry(ui);
          assert.equal(await hash(dest), await hash(local));
          await writeFile(dest, "preserved on cancel");
          await chmod(dest, 0o666);
          await setThrottle(ui, 1);
          await copy(ui, name);
          await conflict(ui, "Replace");
          await inFlight(ui, remote);
          await ui.button("Cancel transfer");
          await terminal(ui, "Canceled");
          await noStages(remote);
          assert.equal(await readFile(dest, "utf8"), "preserved on cancel");
          await setThrottle(ui, null);
          await retry(ui);
          assert.equal(await hash(dest), await hash(local));
          await noStages(remote);
        } finally {
          await setThrottle(ui, null).catch(() => undefined);
        }
      },
    ]);
    cases.push([
      `${p}: permission failure then successful retry; real server restart recovery`,
      async (ui) => {
        await connect(ui, s, p);
        const dir = join(remote, "denied");
        await mkdir(dir);
        await writeFile(join(dir, "permission.txt"), "old");
        await chmod(dir, 0o555);
        const input = join(source, "permission.txt");
        await writeFile(input, `permission ${p}`);
        try {
          await ui.go(`${s.remote(p)}/denied`.replace("//", "/"), "right");
          await ui.go(source);
          await copy(ui, "permission.txt");
          await conflict(ui, "Replace");
          await terminal(ui, "Failed");
          assert.equal(await readFile(join(dir, "permission.txt"), "utf8"), "old");
          await noStages(dir);
          await chmod(dir, 0o777);
          await retry(ui);
          assert.equal(await hash(join(dir, "permission.txt")), await hash(input));
        } finally {
          await chmod(dir, 0o777);
        }
        await ui.go(s.remote(p), "right");
        const name = `restart-${p}.bin`;
        await large(join(source, name), 1);
        await ui.go(source);
        try {
          await setThrottle(ui, 1);
          await copy(ui, name);
          await inFlight(ui, remote);
          activeConn(ui).clear();
          s.docker(["stop", "-t", "0", s.containers.get(p)!]);
          assert.equal(s.docker(["inspect", "--format", "{{.State.Running}}", s.containers.get(p)!]).trim(), "false");
          await setThrottle(ui, null);
          s.docker(["start", s.containers.get(p)!]);
          await s.ready(p);
          await terminal(ui, "Completed", 120000);
          assert.equal(await hash(join(remote, name)), await hash(join(source, name)));
          await noStages(remote);
        } finally {
          await setThrottle(ui, null).catch(() => undefined);
        }
      },
    ]);
  }
  for (const p of ["sftp"] as const) {
    cases.push([
      `${p}: per-item pause/resume/cancel leaves other items running`,
      async (ui) => {
        await connect(ui, s, p);
        const dir = join(root, `items-${p}`);
        await mkdir(dir);
        for (const name of ["item-a.bin", "item-b.bin"]) await large(join(dir, name), 1);
        await ui.go(dir);
        await clear(ui);
        try {
          await setThrottle(ui, 1);
          await ui.key("a", 4);
          await ui.key("F5");
          await ui.button("Show items");
          await ui.button("Pause item-a.bin");
          await ui.wait(`!!(${button("Resume item-a.bin")})`);
          await setThrottle(ui, null);
          await until(
            async () =>
              stat(join(s.path(p), "item-b.bin")).then(
                () => true,
                () => false,
              ),
            "second item completes while first paused",
            90000,
          );
          assert.equal(await hash(join(dir, "item-b.bin")), await hash(join(s.path(p), "item-b.bin")));
          await ui.button("Resume item-a.bin");
          await terminal(ui);
          assert.equal(await hash(join(dir, "item-a.bin")), await hash(join(s.path(p), "item-a.bin")));
          await noStages(s.path(p));
        } finally {
          await setThrottle(ui, null).catch(() => undefined);
        }
      },
    ]);
  }
  cases.push([
    "SHA-256 read-back progress stays active before replacement",
    async (ui) => {
      await connect(ui, s, "sftp");
      await ui.call("Runtime.evaluate", {
        expression: "window.crane.prefs.set({ verifyCopiedFiles: true })",
        awaitPromise: true,
      });
      const dir = join(root, "verification");
      await mkdir(dir);
      await large(join(dir, "verified.bin"), 1);
      await writeFile(join(s.path("sftp"), "verified.bin"), "original");
      await ui.go(dir);
      s.exec("sftp", ["tc", "qdisc", "replace", "dev", "eth0", "root", "netem", "delay", "8ms"]);
      try {
        await copy(ui, "verified.bin");
        await conflict(ui, "Replace");
        await ui.wait(
          "document.querySelector('[aria-label=\"Transfer queue\"]').innerText.includes('Verifying…')",
          "visible SHA-256 phase",
          60000,
        );
        assert.equal(await readFile(join(s.path("sftp"), "verified.bin"), "utf8"), "original");
        await ui.wait(
          "document.querySelector('[aria-label=\"Transfer queue\"]').innerText.includes('checked')",
          "separate bytes checked",
        );
        await terminal(ui);
        assert.equal(await hash(join(dir, "verified.bin")), await hash(join(s.path("sftp"), "verified.bin")));
      } finally {
        s.exec("sftp", ["tc", "qdisc", "del", "dev", "eth0", "root"]);
        await ui
          .call("Runtime.evaluate", {
            expression: "window.crane.prefs.set({ verifyCopiedFiles: false })",
            awaitPromise: true,
          })
          .catch(() => undefined);
      }
    },
  ]);
  cases.push([
    "SFTP-to-FTP copy, Keep Both, cancellation, retry and pane restoration",
    async (ui) => {
      await connect(ui, s, "ftp");
      await ui.go(source);
      await connect(ui, s, "sftp", "left");
      const name = "remote-copy.bin";
      await large(join(s.path("sftp"), name), 1);
      await ui.go(s.remote("sftp"), "left");
      await copy(ui, name);
      await terminal(ui);
      assert.equal(await hash(join(s.path("sftp"), name)), await hash(join(s.path("ftp"), name)));
      for (const label of ["Replace Local Pane with Remote…", "Restore Local Pane", "Disconnect"]) {
        assert.equal(
          await ui.read(`!!document.querySelector('[data-pane] [aria-label="${label}"]')`),
          false,
          `no ${label} button`,
        );
      }
      await writeFile(join(s.path("ftp"), name), "remote original");
      await chmod(join(s.path("ftp"), name), 0o666);
      try {
        await setThrottle(ui, 1);
        await copy(ui, name);
        await conflict(ui, "Replace");
        await inFlight(ui, s.path("ftp"));
        await ui.button("Cancel transfer");
        await terminal(ui, "Canceled");
        await noStages(s.path("ftp"));
        assert.equal(await readFile(join(s.path("ftp"), name), "utf8"), "remote original");
        await setThrottle(ui, null);
        await retry(ui);
        assert.equal(await hash(join(s.path("sftp"), name)), await hash(join(s.path("ftp"), name)));
      } finally {
        await setThrottle(ui, null).catch(() => undefined);
      }
      await disconnect(ui, "left");
      await ui.wait(`!(${connected("left")}) && ${connected()}`);
      await ui.wait(`${grid()}.getAttribute('aria-label')==='Local files'`);
    },
  ]);
  cases.push([
    "compare folders: local to SFTP, FTP and FTPS copies only the reviewed rows",
    async (ui) => {
      // Old source times make the result deterministic: SFTP keeps them, while
      // the fixture FTP server has no MFMT, so its copies keep the upload time.
      const old = new Date("2024-06-02T08:30:00Z");
      for (const p of protocols) {
        const src = join(root, `compare-${p}`);
        const dest = join(s.path(p), `compare-${p}`);
        await mkdir(join(src, "nested"), { recursive: true });
        await mkdir(join(src, "empty"), { recursive: true });
        await mkdir(dest, { recursive: true });
        await chmod(dest, 0o777);
        const files: Record<string, string> = {
          "new.txt": `new for ${p}`,
          "changed.txt": `source side for ${p}`,
          "nested/deep.txt": `deep for ${p}`,
          "skip.txt": "left out",
        };
        for (const [path, body] of Object.entries(files)) {
          await writeFile(join(src, path), body);
          await utimes(join(src, path), old, old);
        }
        await writeFile(join(dest, "changed.txt"), "old");
        await writeFile(join(dest, "dest-only.txt"), "keep me");
        await chmod(join(dest, "changed.txt"), 0o666);

        await connect(ui, s, p);
        await ui.go(`${s.remote(p)}/compare-${p}`.replace("//", "/"), "right");
        await ui.go(src);
        await clear(ui);
        await openComparison(ui);
        assert.deepEqual(await comparisonRow(ui, "changed.txt"), { action: "replace", selected: false }, p);
        assert.deepEqual(await comparisonRow(ui, "dest-only.txt"), { action: "none", selected: false }, p);
        // Opt into the changed file and out of skip.txt.
        await ui.click(comparison.checkbox("changed.txt"));
        await ui.wait(`${comparison.row("changed.txt")}.getAttribute('aria-selected')==='true'`, "changed row selected");
        await ui.click(comparison.checkbox("skip.txt"));
        await ui.wait(`${comparison.row("skip.txt")}.getAttribute('aria-selected')==='false'`, "skip.txt deselected");
        assert.deepEqual(await tree(dest), { "changed.txt": hashText("old"), "dest-only.txt": hashText("keep me") });
        await copyComparison(ui);
        await terminal(ui);

        // Checked on the server's own disk, not through Crane.
        const expected = await tree(src);
        delete expected["skip.txt"];
        expected["dest-only.txt"] = hashText("keep me");
        assert.deepEqual(await tree(dest), expected, `${p}: destination tree`);
        await noStages(dest);

        // Comparing again: skip.txt is still to copy; the copies match on SFTP and read as changed on FTP.
        await openComparison(ui);
        assert.deepEqual(await comparisonRow(ui, "skip.txt"), { action: "copy", selected: true }, p);
        const copied = p === "sftp" ? "none" : "replace";
        for (const path of ["new.txt", "changed.txt", "nested/deep.txt"])
          assert.equal((await comparisonRow(ui, path))?.action, copied, `${p}: ${path}`);
        assert.equal((await comparisonRow(ui, "empty"))?.action, "none", p);
        await ui.click(button("Close", comparison.dialog));
        await ui.wait(`!${comparison.dialog}`, "comparison closed");
      }
    },
  ]);
  cases.push([
    "compare folders: SFTP to FTP copies the reviewed rows, then Compare Again after a permission failure",
    async (ui) => {
      const srcDir = join(s.path("sftp"), "compare-r2r-src");
      const dest = join(s.path("ftp"), "compare-r2r-dest");
      const locked = join(dest, "locked");
      await mkdir(join(srcDir, "locked"), { recursive: true });
      await mkdir(join(srcDir, "only", "empty"), { recursive: true });
      await writeFile(join(srcDir, "copy.txt"), "server to server");
      await writeFile(join(srcDir, "locked", "inner.txt"), "blocked at first");
      await mkdir(locked, { recursive: true });
      await chmod(dest, 0o777);
      await chmod(locked, 0o555);
      try {
        await connect(ui, s, "ftp");
        await ui.go("/compare-r2r-dest", "right");
        await connect(ui, s, "sftp", "left");
        await ui.go(`${s.remote("sftp")}/compare-r2r-src`, "left");
        await clear(ui);
        await openComparison(ui);
        for (const path of ["copy.txt", "locked/inner.txt", "only", "only/empty"])
          assert.deepEqual(await comparisonRow(ui, path), { action: "copy", selected: true }, path);
        await copyComparison(ui);

        // The read-only folder on the FTP server stops one file; the rest land.
        await ui.wait(`!!(${comparison.outcome})?.innerText.includes("locked/inner.txt")`, "partial copy reported", 60000);
        const report = await ui.read<string>(`(${comparison.outcome}).innerText`);
        assert.ok(report.includes("locked/inner.txt") && report.includes("1 file not copied"), report);
        assert.deepEqual(await tree(dest), {
          "copy.txt": hashText("server to server"),
          locked: "directory",
          only: "directory",
          "only/empty": "directory",
        });

        // Fix the folder; Compare Again offers the missing file and copying it finishes the job.
        await chmod(locked, 0o777);
        await ui.click(button("Compare Again", comparison.outcome));
        await ui.wait(`!!${comparison.dialog}`, "comparison reopened");
        await ui.wait(
          `(${comparison.inDialog("[data-testid=comparison-status]")})?.innerText.startsWith('Comparison complete')`,
          "comparison complete again",
          60000,
        );
        assert.deepEqual(await comparisonRow(ui, "locked/inner.txt"), { action: "copy", selected: true });
        assert.equal((await comparisonRow(ui, "only/empty"))?.action, "none");
        const jobs = await jobCount(ui);
        await copyComparison(ui);
        await ui.wait(`document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length > ${jobs}`, "second copy");
        await terminal(ui);
        assert.equal(await hash(join(locked, "inner.txt")), await hash(join(srcDir, "locked", "inner.txt")));
        await noStages(dest);
      } finally {
        await chmod(locked, 0o777);
      }
      await disconnect(ui, "left");
      await ui.wait(`!(${connected("left")}) && ${connected()}`);
    },
  ]);
  cases.push([
    "disconnect and local-pane restoration discard pending remote listings",
    async (ui) => {
      async function delayed(id: string): Promise<void> {
        s.exec("sftp", ["tc", "qdisc", "replace", "dev", "eth0", "root", "netem", "delay", "200ms"]);
        try {
          await ui.click(grid(id));
          await ui.button("Refresh");
          await ui.wait(`${pane(id)}?.getAttribute('aria-busy')==='true'`, "listing is pending");
          await closeRemote(ui, id);
          await ui.wait(`!(${connected(id)})`, "remote backend removed");
          const deadline = Date.now() + 500;
          await until(
            async () => {
              assert.equal(await ui.read(connected(id)), false, "stale response recreated a remote pane");
              if (id === "left") assert.equal(await ui.read<string>(`${grid(id)}.getAttribute('aria-label')`), "Local files");
              return Date.now() >= deadline;
            },
            "late response observation window",
            4000,
          );
        } finally {
          s.exec("sftp", ["tc", "qdisc", "del", "dev", "eth0", "root"]);
        }
      }
      await connect(ui, s, "sftp");
      await delayed("right");
    },
  ]);

  cases.push([
    "Go to Folder targets the pane that opened it",
    async (ui) => {
      const gotoLocal = join(root, "goto-local");
      await mkdir(gotoLocal, { recursive: true });
      await mkdir(join(s.path("sftp"), "goto-target"), { recursive: true });
      await connect(ui, s, "sftp", "right");
      await ui.go(gotoLocal);
      const leftBefore = await ui.read<string>(`${pane("left")}?.querySelector('nav[aria-label=Path]')?.innerText || ''`);
      await ui.click(grid("left"));
      await withDesktopFocus(async () => {
        await ui.runNativeRaw("get name");
        const morePoint = await ui.read<{ x: number; y: number }>(
          `(()=>{const r=document.querySelector('[data-pane="right"] button[aria-label=More]').getBoundingClientRect();return {x:window.screenX+r.x+r.width/2,y:window.screenY+r.y+r.height/2}})()`,
        );
        runSwift("test-server/ui/warp-pointer.swift", [String(morePoint.x), String(morePoint.y)], 10000);
        await pressFocused(ui, `document.querySelector('[data-pane="right"] button[aria-label=More]')`);
        await delay(150);
        const menu = runSwift("test-server/ui/pane-menu.swift", [String(ui.child!.pid), "Go to Folder…"], 30000);
        assert.match(menu, /Go to Folder/, "pane menu opened");
      });
      await ui.wait("!!document.querySelector('[role=dialog] input')", "go to folder from the right menu");
      assert.equal(
        await ui.read<string>("document.querySelector('[role=dialog] input').value"),
        s.remote("sftp"),
        "dialog seeds the right pane",
      );
      await ui.fill("document.querySelector('[role=dialog] input')", join(s.remote("sftp"), "goto-target"));
      await ui.button("Go");
      await ui.wait("!document.querySelector('[role=dialog]')", "go to folder closed");
      await ui.wait(
        `${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText.includes('goto-target')`,
        "right pane navigated",
      );
      const rightAfter = await ui.read<string>(`${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText || ''`);
      const leftAfter = await ui.read<string>(`${pane("left")}?.querySelector('nav[aria-label=Path]')?.innerText || ''`);
      assert.ok(rightAfter.includes("goto-target"), "right pane navigated");
      assert.equal(leftAfter, leftBefore, "left pane did not navigate");
      // Return to the SFTP root so the next case can reuse this connection.
      await ui.click(
        `[...${pane("right")}.querySelectorAll('nav[aria-label=Path] button')].find(e=>e.innerText.trim()==='crane')`,
      );
      await ui.wait(
        `!${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText.includes('goto-target')`,
        "right pane returned to root",
      );
    },
  ]);
  cases.push([
    "Finder drop uploads to the SFTP pane and a folder row, and copies into the local pane",
    async (ui) => {
      const source = join(root, "finder-source");
      const nested = join(source, "nested");
      const remoteRow = "finder-row";
      await mkdir(nested, { recursive: true });
      await writeFile(join(source, "alpha.txt"), "alpha\n");
      await writeFile(join(source, "beta.txt"), "beta\n");
      await writeFile(join(nested, "gamma.txt"), "gamma\n");
      await mkdir(join(s.path("sftp"), remoteRow), { recursive: true });

      const paths = [join(source, "alpha.txt"), nested];
      const backgroundPoint = (id: "left" | "right"): Promise<{ x: number; y: number }> =>
        ui.read<{ x: number; y: number }>(
          `(() => { const r = ${grid(id)}.getBoundingClientRect(); return { x: r.left + 30, y: r.top + r.height / 2 }; })()`,
        );
      const rowPoint = (name: string, id: "left" | "right"): Promise<{ x: number; y: number }> =>
        ui.read<{ x: number; y: number }>(
          `(() => { const r = ${row(name, id)}.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`,
        );
      const expectNoJobs = async (message: string): Promise<void> => {
        const deadline = Date.now() + 60;
        await until(
          async () => {
            assert.equal(
              await ui.read<number>("document.querySelectorAll('#transfer-panel-jobs > [role=listitem]').length"),
              0,
              message,
            );
            return Date.now() >= deadline;
          },
          message,
          3000,
        );
      };

      await connect(ui, s, "sftp");
      await clear(ui);
      await ui.go(s.remote("sftp"), "right");
      let point = await rowPoint(remoteRow, "right");
      const before = await jobCount(ui);
      await dropFinderPaths(ui, point.x, point.y, paths);
      await dropJobsDone(ui, before);
      assert.equal(await hash(join(s.path("sftp"), remoteRow, "alpha.txt")), await hash(join(source, "alpha.txt")));
      assert.equal(await hash(join(s.path("sftp"), remoteRow, "nested", "gamma.txt")), await hash(join(nested, "gamma.txt")));

      await clear(ui);
      await ui.go(source);
      point = await backgroundPoint("left");
      await dropFinderPaths(ui, point.x, point.y, paths);
      await expectNoJobs("same-folder Finder drop is ignored");

      await ui.go(nested);
      point = await backgroundPoint("left");
      await dropFinderPaths(ui, point.x, point.y, [nested]);
      await ui.wait(`document.body.innerText.includes("Can't copy a folder into itself")`, "folder-into-itself toast");
    },
  ]);
  cases.push([
    "two local panes: confirm replaces server, rule 8, sidebar clicks and two-server confirm",
    async (ui) => {
      const shortcut = 'keystroke "k" using {command down, shift down}';
      await connect(ui, s, "sftp", "right");
      await connect(ui, s, "sftp", "left");

      // Sidebar click with two servers asks first; Escape leaves both connected.
      await ui.click(grid("right"));
      await ui.click(sidebarRow("Downloads"));
      await ui.wait("document.body.innerText.includes('Disconnect from 127.0.0.1?')", "two servers ask first");
      assert.equal(await ui.read(connected("left")), true, "left server still connected");
      assert.equal(await ui.read(connected("right")), true, "right server still connected");
      await ui.key("Escape");
      await ui.wait("!document.querySelector('[role=dialog]')", "Escape leaves both connected");
      assert.equal(await ui.read(connected("right")), true, "the active server was not dropped");

      // Shift+Cmd+K on right server asks, Escape cancels, Disconnect replaces right only.
      await ui.nativeAsync(shortcut);
      await ui.wait("document.body.innerText.includes('Disconnect from 127.0.0.1?')", "replace confirm");
      await ui.key("Escape");
      await ui.wait("!document.querySelector('[role=dialog]')", "Escape cancels");
      assert.equal(await ui.read(connected("right")), true, "Cancel keeps the right server");

      await ui.nativeAsync(shortcut);
      await ui.wait("document.body.innerText.includes('Disconnect from 127.0.0.1?')", "replace confirm again");
      await ui.button("Disconnect", "document.querySelector('[role=dialog]')");
      activeConn(ui).delete("right");
      await ui.wait(`!${connected("right")} && ${grid("right")}.getAttribute('aria-label')==='Local files'`, "right replaced");
      assert.equal(await ui.read(connected("left")), true, "the left server stays connected");

      // Sidebar click follows the active local right pane, and disconnecting left keeps it (rule 8).
      await ui.click(grid("right"));
      await ui.click(sidebarRow("Documents"));
      await ui.wait(
        `${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText.includes('Documents')`,
        "the click navigates the local pane",
      );
      const rightPath = await ui.read<string>(`${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText ?? ''`);
      await disconnect(ui, "left");
      await ui.wait(`${grid("left")}.getAttribute('aria-label')==='Local files'`, "left local restored");
      assert.equal(await ui.read(connected("right")), false, "the right pane is not a server");
      assert.equal(
        await ui.read(`${pane("right")}?.querySelector('nav[aria-label=Path]')?.innerText ?? ''`),
        rightPath,
        "the right local folder is unchanged",
      );
    },
  ]);
  cases.push([
    "two local panes: a connection replaces the right Local pane without a confirm",
    async (ui) => {
      await disconnect(ui, "left");
      await disconnect(ui);
      // The previous case can already leave two Local panes, which hides Open New Local Pane.
      const rightLocal = `!!${grid("right")} && ${grid("right")}.getAttribute('aria-label')==='Local files'`;
      if (!(await ui.read(rightLocal))) await ui.button("Open New Local Pane");
      await ui.wait(rightLocal, "right local");
      await ui.click(grid("left"));
      await ui.key("k", 4);
      await form(ui, s, "sftp");
      assert.equal(
        await ui.read("document.body.innerText.includes('Disconnect from 127.0.0.1?')"),
        false,
        "no confirm while connecting over a Local pane",
      );
      await ui.button("Connect");
      await ui.wait(`document.body.innerText.includes('Unknown Host') || ${connected("right")}`, "trust or connection", 20000);
      if (await ui.read("document.body.innerText.includes('Unknown Host')")) await ui.button("Trust");
      await finishConnect(ui);
      activeConn(ui).set("right", "sftp:password");
      await ui.wait(`!document.querySelector('[role=dialog]')`, "connect dialog closed");
    },
  ]);
  cases.push([
    "two local panes: the confirm asks once while a server transfer is paused",
    async (ui) => {
      await connect(ui, s, "sftp", "right");
      await mkdir(source, { recursive: true });
      await ui.go(source, "left");
      const name = "paused-two-pane.bin";
      await large(join(source, name));
      await ui.button("Refresh");
      await ui.select(name, "left");
      // Slow the job down so the pause control is still there on a fast localhost.
      await ui.call("Runtime.evaluate", {
        expression: "window.crane.prefs.set({ speedLimitEnabled: true, speedLimitMBps: 1 })",
        awaitPromise: true,
      });
      let pausedId: string | undefined;
      try {
        await ui.key("F5");
        // Pause through the transfer API: the job can finish before a pointer
        // click reaches the panel on a fast localhost.
        const paused = await ui.call("Runtime.evaluate", {
          expression: `(async()=>{for(let i=0;i<200;i++){const jobs=await window.crane.transfer.snapshots();const j=jobs.at(-1);if(j&&!['completed','failed','canceled'].includes(j.state)){await window.crane.transfer.pause(j.id);return {id:j.id};}await new Promise(r=>setTimeout(r,50));}return {};})()`,
          awaitPromise: true,
          returnByValue: true,
        });
        const pausedJob = (paused.result?.value ?? {}) as { id?: string };
        assert.ok(pausedJob.id, "the upload is running and paused");
        pausedId = pausedJob.id;

        await ui.button("Open New Local Pane");
        await ui.wait("document.body.innerText.includes('Disconnect from 127.0.0.1?')", "confirm with a paused upload");
        assert.equal(
          await ui.read<number>(
            `[...document.querySelectorAll('[role=dialog]')].filter(e=>e.innerText.includes('Disconnect from 127.0.0.1?')).length`,
          ),
          1,
          "one confirm only",
        );
        await ui.button("Disconnect", "document.querySelector('[role=dialog]')");
        await ui.wait(
          `!${connected("right")} && ${grid("right")}.getAttribute('aria-label')==='Local files'`,
          "server replaced",
        );
      } finally {
        // A failed case must not throttle every later transfer, and the paused upload,
        // left waiting for its disconnected server, must not linger into later cases.
        await ui
          .call("Runtime.evaluate", {
            expression: `(async()=>{await window.crane.prefs.set({ speedLimitEnabled: false });${
              pausedId ? `await window.crane.transfer.cancel(${JSON.stringify(pausedId)});` : ""
            }})()`,
            awaitPromise: true,
          })
          .catch(() => undefined);
      }
    },
  ]);
  // Relaunch scenarios last: they leave unrelated partial files on the servers while
  // they run, and the full suite schedules them after the other lanes finish.
  for (const [p, upload, download] of [
    ["sftp", "quit", "kill"],
    ["ftp", "kill", "quit"],
    ["ftps", "quit", "kill"],
  ] as const)
    cases.push([
      `transfer recovery: ${p} upload after a ${upload} and download after a ${download} resume on relaunch`,
      async (ui) => {
        await recoveryRound(ui, s, root, "local", p, upload);
        await recoveryRound(ui, s, root, p, "local", download);
      },
    ]);
  cases.push([
    "transfer recovery: server to server resumes after a quit and after a forced kill",
    async (ui) => {
      await recoveryRound(ui, s, root, "sftp", "ftp", "quit");
      await recoveryRound(ui, s, root, "ftps", "sftp", "kill");
    },
  ]);
  return cases;
}
