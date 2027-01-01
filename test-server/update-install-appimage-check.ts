/**
 * Runs an AppImage update in its own process, from download to starting the new
 * file after Crane quits. The "AppImage" is a shell script, and nothing is
 * ever really downloaded.
 */
import { type SpawnOptions, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { homedir, tmpdir } from "node:os";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mock } from "bun:test";

const root = mkdtempSync(join(tmpdir(), "crane-update-appimage-"));
const downloads = join(root, "Downloads");
const apps = join(root, "Apps");
const started = join(root, "started");
const current = join(apps, "My Crane.AppImage");
const version = "9.9.9";
const name = `crane-${version}.AppImage`;
const downloadUrl = `https://github.com/framwrk/crane/releases/download/v${version}/${name}`;
const update = Buffer.from(`#!/bin/sh\necho "[$APPIMAGE]" > '${started}'\n`);
mkdirSync(downloads);
mkdirSync(apps);
writeFileSync(current, "old", { mode: 0o755 });
// As the AppImage runtime does, with this program as the one inside it.
process.env.APPDIR = dirname(process.execPath);
process.env.APPIMAGE = current;

mock.module("electron", () => ({
  app: { getPath: () => downloads },
  dialog: { showErrorBox: (_title: string, content: string) => assert.fail(content) },
  shell: { openPath: () => assert.fail("opened the AppImage while Crane was running") },
}));
mock.module("../src/main/services/logger", () => ({ log: () => {} }));
mock.module("../src/main/utils/broadcast", () => ({ broadcast: () => {} }));

globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (String(input) === downloadUrl) return new Response(update);
  const digest = `sha256:${createHash("sha256").update(update).digest("hex")}`;
  return Response.json({
    tag_name: `v${version}`,
    draft: false,
    assets: [{ name, browser_download_url: downloadUrl, digest }],
  });
}) as typeof fetch;

const { downloadUpdate, installUpdate, launchPendingInstaller, onInstallerOpen } =
  await import("../src/main/services/update-downloader");

// Stands in for the Crane that is quitting.
const crane = spawn("sleep", ["30"], { stdio: "ignore" });

try {
  await downloadUpdate({ version, url: "", prerelease: false, downloadUrl, notes: null }, "AppImage");
  assert.equal(readFileSync(current, "utf8"), "old", "a download alone must not touch the running AppImage");

  let quits = 0;
  const quit = new Promise<void>((resolve) =>
    onInstallerOpen(() => {
      quits += 1;
      resolve();
    }),
  );
  if (process.getuid?.() !== 0) {
    // A folder Crane can't write to: it stays open and the AppImage stays as it was.
    chmodSync(apps, 0o500);
    await assert.rejects(installUpdate(version, "AppImage"), /^Error: Could not replace .*My Crane\.AppImage: EACCES/);
    chmodSync(apps, 0o700);
    assert.equal(readFileSync(current, "utf8"), "old");
  }

  await installUpdate(version, "AppImage");
  await quit;
  assert.equal(quits, 1);
  assert.deepEqual(readFileSync(current), update);
  assert.equal(statSync(current).mode & 0o777, 0o755);
  assert.deepEqual(readdirSync(apps), ["My Crane.AppImage"]);

  let child: ReturnType<typeof spawn> | undefined;
  launchPendingInstaller(((file: string, args: string[], options: SpawnOptions) => {
    assert.deepEqual(options, { ...options, cwd: homedir(), detached: true, stdio: "ignore" });
    child = spawn(
      file,
      args.map((arg) => (arg === String(process.pid) ? String(crane.pid) : arg)),
      options,
    );
    return child;
  }) as unknown as typeof spawn);
  await Bun.sleep(400);
  assert.equal(existsSync(started), false, "the new Crane must wait until the old one has quit");
  const exited = new Promise((resolve) => child?.on("exit", resolve));
  crane.kill();
  await exited;
  // Crane's own AppImage variables must not reach the new one.
  assert.equal(readFileSync(started, "utf8"), "[]\n");
  launchPendingInstaller((() => assert.fail("started twice")) as unknown as typeof spawn);
} finally {
  crane.kill();
  rmSync(root, { recursive: true, force: true });
}
