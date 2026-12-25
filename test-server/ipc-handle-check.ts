/**
 * Runs the shared IPC `handle` wrapper against a mocked `electron` module in
 * its own process so `mock.module("electron", ...)` does not leak into other
 * test files in the same `bun test` worker.
 */
import assert from "node:assert/strict";
import { call } from "../src/shared/ipc/ipc-definition";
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

handle(call<[a: number, b: number], number>("test:sync", 2), (a: number, b: number) => a + b);
handle(call<[name: string], string>("test:async", 1), async (name: string) => `hello ${name}`);
handle(call<[], void>("test:errno", 0), async () => {
  const err: NodeJS.ErrnoException = new Error("file missing");
  err.code = "ENOENT";
  throw err;
});
handle(call<[], void>("test:plain", 0), () => {
  throw new Error("boom");
});
handle(call<[], void>("test:string", 0), () => {
  throw "raw failure";
});

// `bun run typecheck:test` fails here if a handler that contradicts its definition starts to compile.
const textLength = call<[text: string], number>("test:textLength", 1);
// @ts-expect-error the handler takes a different input than its definition
handle(textLength, (text: number) => text);
// @ts-expect-error the handler returns a different result than its definition
handle(textLength, (text: string) => text);
// @ts-expect-error the handler needs an argument its definition doesn't have
handle(textLength, (text: string, extra: number) => text.length + extra);
// @ts-expect-error the argument count must match the arguments
call<[text: string], number>("test:textLength", 2);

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
