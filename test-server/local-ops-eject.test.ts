import { expect, test } from "bun:test";
import { join } from "node:path";

test("ejectVolume rejects the boot volume and paths that are not mounted volumes", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "local-ops-eject-check.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

test.if(process.platform === "linux")("ejecting falls back to unmounting, and says why neither worked", () => {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "local-ops-eject-linux-check.ts")], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});
