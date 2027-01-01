/**
 * Runs a Windows update in its own process, from download to starting the
 * installer after Crane quits. Nothing is ever really downloaded or started.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mock } from "bun:test";
import type { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const downloads = mkdtempSync(join(tmpdir(), "crane-update-win-"));
const version = "9.9.9";
const name = `crane-${version}-setup.exe`;
const downloadUrl = `https://github.com/framwrk/crane/releases/download/v${version}/${name}`;
const installer = Buffer.from("test installer");
const errorBoxes: string[] = [];

mock.module("electron", () => ({
  app: { getPath: () => downloads },
  dialog: { showErrorBox: (_title: string, content: string) => errorBoxes.push(content) },
  shell: { openPath: () => assert.fail("opened the installer while Crane was running") },
}));
mock.module("../src/main/services/logger", () => ({ log: () => {} }));
mock.module("../src/main/utils/broadcast", () => ({ broadcast: () => {} }));

globalThis.fetch = (async (input: RequestInfo | URL) => {
  if (String(input) === downloadUrl) return new Response(installer);
  const digest = `sha256:${createHash("sha256").update(installer).digest("hex")}`;
  const assets = [
    { name: `crane-${version}.dmg`, browser_download_url: downloadUrl.replace(name, "mac"), digest },
    { name, browser_download_url: downloadUrl, digest },
  ];
  return Response.json({ tag_name: `v${version}`, draft: false, assets });
}) as typeof fetch;

const { downloadUpdate, installUpdate, launchPendingInstaller, onInstallerOpen } =
  await import("../src/main/services/update-downloader");

const started: unknown[][] = [];
const start = ((...args: unknown[]) => {
  started.push(args);
  return { pid: undefined, on: () => {}, unref: () => {} };
}) as unknown as typeof spawn;

try {
  const path = await downloadUpdate({ version, url: "", prerelease: false, downloadUrl, notes: null }, "exe");
  assert.equal(path, join(downloads, name));
  assert.deepEqual(readFileSync(path), installer);
  launchPendingInstaller(start);
  assert.deepEqual(started, [], "a download alone must not start the installer");

  const quit = new Promise<void>((resolve) => onInstallerOpen(resolve));
  await installUpdate(version, "exe");
  await quit;
  assert.deepEqual(started, [], "the installer must wait until Crane has quit");

  launchPendingInstaller(start);
  launchPendingInstaller(start);
  assert.deepEqual(started, [[path, ["--updated"], { cwd: downloads, detached: true, stdio: "ignore" }]]);
  assert.equal(errorBoxes.length, 1);
  assert.ok(errorBoxes[0]?.includes(path));
} finally {
  rmSync(downloads, { recursive: true, force: true });
}
