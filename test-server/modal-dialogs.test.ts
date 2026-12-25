import { expect, test } from "bun:test";
import { join } from "node:path";

test("every dialog blocks file shortcuts while it is open", () => {
  // The transfer and agent stores bind their events once per process, so the
  // check runs in its own.
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "modal-dialogs-check.ts")], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
