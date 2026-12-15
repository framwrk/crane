import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const fixture = join(import.meta.dir, "ipc-handle-check.ts");

describe("shared IPC handle wrapper (Q29)", () => {
  test("wraps sync, async, and thrown errors in an IpcResult envelope", () => {
    const result = Bun.spawnSync([process.execPath, fixture], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test("only src/main/ipc/handle.ts defines function handle()", () => {
    const ipcDir = join(import.meta.dir, "..", "src", "main", "ipc");
    const files = readdirSync(ipcDir).filter((f) => f.endsWith(".ts"));
    const definers = files.filter((file) => {
      const src = readFileSync(join(ipcDir, file), "utf8");
      return /\bfunction\s+handle\s*</.test(src) || /\bfunction\s+handle\s*\(/.test(src);
    });
    expect(definers).toEqual(["handle.ts"]);
  });
});
