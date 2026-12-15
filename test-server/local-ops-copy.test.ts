/**
 * `fs.rename` preserves mtime and mode on the same volume, but the EXDEV
 * fallback in `moveMany` must opt into `preserveTimestamps`. It runs in its own
 * process because local-ops imports electron and Bun shares module mocks across
 * test files.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const fixture = join(import.meta.dir, "local-ops-copy-check.ts");

test("EXDEV move preserves file mtime and mode", () => {
  const result = Bun.spawnSync([process.execPath, fixture], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
