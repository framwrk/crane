import { expect, test } from "bun:test";
import { join } from "node:path";

test("failed transfers announce from exactly one live region, including before the initial snapshot", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "transfer-toast-check.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
