/**
 * Runs the shared IPC `handle` wrapper against a mocked `electron` module in
 * its own process so `mock.module("electron", ...)` does not leak into other
 * test files in the same `bun test` worker.
 */
import assert from "node:assert/strict";
import { mock } from "bun:test";

type RegisteredHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const handlers = new Map<string, RegisteredHandler>();

mock.module("electron", () => ({
  ipcMain: {
    handle: (channel: string, listener: RegisteredHandler) => {
      handlers.set(channel, listener);
    },
  },
}));

const { handle } = await import("../src/main/ipc/handle");

handle("test:sync", (a: number, b: number) => a + b);
handle("test:async", async (name: string) => `hello ${name}`);
handle("test:errno", async () => {
  const err: NodeJS.ErrnoException = new Error("file missing");
  err.code = "ENOENT";
  throw err;
});
handle("test:plain", () => {
  throw new Error("boom");
});
handle("test:string", () => {
  throw "raw failure";
});

assert.deepEqual(await handlers.get("test:sync")!({}, 2, 3), { ok: true, value: 5 });
assert.deepEqual(await handlers.get("test:async")!({}, "crane"), { ok: true, value: "hello crane" });
assert.deepEqual(await handlers.get("test:errno")!({}), {
  ok: false,
  error: { code: "ENOENT", message: "file missing" },
});
assert.deepEqual(await handlers.get("test:plain")!({}), {
  ok: false,
  error: { code: "EUNKNOWN", message: "boom" },
});
assert.deepEqual(await handlers.get("test:string")!({}), {
  ok: false,
  error: { code: "EUNKNOWN", message: "raw failure" },
});
