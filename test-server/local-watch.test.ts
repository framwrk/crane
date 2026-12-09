import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stopAllWatchers, watchDir } from "../src/main/services/local-watch";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dirs: string[] = [];
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** FSEvents latency varies with machine load, so poll instead of one fixed wait. */
async function untilNotified(calls: () => number): Promise<void> {
  const end = Date.now() + 2000;
  while (calls() === 0 && Date.now() < end) await wait(50);
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "crane-watch-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  stopAllWatchers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a file created in the folder produces one debounced notify", async () => {
  const dir = tempDir();
  let calls = 0;
  watchDir("left", dir, () => calls++);
  // Let Bun's watcher arm before the write; a same-tick write can be missed.
  await wait(100);
  writeFileSync(join(dir, "a.txt"), "a");
  await untilNotified(() => calls);
  expect(calls).toBe(1);
  await wait(500);
  expect(calls).toBe(1);
});

test("a burst of writes stays bounded by the max wait", async () => {
  const dir = tempDir();
  let calls = 0;
  watchDir("left", dir, () => calls++);
  await wait(100);
  for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f-${i}.txt`), "x");
  await wait(1500);
  expect(calls).toBeGreaterThanOrEqual(1);
  expect(calls).toBeLessThanOrEqual(3);
});

test(".DS_Store is ignored", async () => {
  const dir = tempDir();
  let calls = 0;
  watchDir("left", dir, () => calls++);
  await wait(100);
  writeFileSync(join(dir, ".DS_Store"), "x");
  await wait(500);
  expect(calls).toBe(0);
});

test("watching the same path twice keeps one watcher", async () => {
  const dir = tempDir();
  let calls = 0;
  watchDir("left", dir, () => calls++);
  watchDir("left", dir, () => calls++);
  await wait(100);
  writeFileSync(join(dir, "a.txt"), "a");
  await untilNotified(() => calls);
  expect(calls).toBe(1);
});

test("stopping a watcher ends notifications", async () => {
  const dir = tempDir();
  let calls = 0;
  watchDir("right", dir, () => calls++);
  watchDir("right", null, () => calls++);
  writeFileSync(join(dir, "a.txt"), "a");
  await wait(500);
  expect(calls).toBe(0);
});

test("a failed setup stays silent so the renderer cannot retry in a loop", async () => {
  const dir = join(tempDir(), "missing");
  let calls = 0;
  expect(watchDir("left", dir, () => calls++)).toBe(false);
  await wait(100);
  expect(calls).toBe(0);
});

// Bun's macOS fs.watch never reports a watched directory being deleted (Node
// and Electron do, and local-watch closes and notifies on the next event).
// That branch stays covered in the app rather than here.
