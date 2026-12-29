/**
 * Loads the real preload against a mocked `electron` module in its own process
 * so `mock.module("electron", ...)` does not leak into other test files, then
 * checks what it exposes against the IPC contract.
 */
import { type CraneApi, ipcContract } from "../src/shared/ipc/ipc-contract";
import type { IpcDefinition } from "../src/shared/ipc/ipc-definition";
import type { IpcResult } from "../src/shared/ipc/ipc.types";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "bun:test";

type Listener = (event: unknown, ...payload: unknown[]) => void;
type ExposedFunction = (...args: unknown[]) => unknown;

const exposed: Record<string, unknown> = {};
const invoked: unknown[][] = [];
const sent: unknown[][] = [];
const listeners = new Map<string, Listener>();
let reply: IpcResult<unknown> = { ok: true, value: "reply" };

mock.module("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      exposed[key] = value;
    },
  },
  ipcRenderer: {
    invoke: async (...args: unknown[]) => {
      invoked.push(args);
      return reply;
    },
    send: (...args: unknown[]) => {
      sent.push(args);
    },
    on: (channel: string, listener: Listener) => {
      listeners.set(channel, listener);
    },
    removeListener: (channel: string, listener: Listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    },
  },
  webUtils: { getPathForFile: () => "/dropped/file" },
}));
Object.defineProperty(process, "contextIsolated", { value: true });

// A computed path keeps the preload out of tsconfig.test.json; tsconfig.node.json already checks it.
await import(join(import.meta.dir, "..", "src", "preload", "index"));

const contract: Record<string, Record<string, IpcDefinition>> = ipcContract;
const functions = exposed.crane as Record<string, Record<string, ExposedFunction>>;
const crane = exposed.crane as CraneApi;

// Nothing but the contract's names reaches the page, and nothing but functions.
assert.deepEqual(Object.keys(exposed), ["crane"]);
const names = (groups: Record<string, object>): string[] =>
  Object.entries(groups)
    .flatMap(([group, members]) => Object.keys(members).map((name) => `${group}.${name}`))
    .sort();
assert.deepEqual(names(functions), [...names(contract), "transfer.pathForFile"].sort());
for (const members of Object.values(functions)) {
  for (const member of Object.values(members)) assert.equal(typeof member, "function");
}
assert.equal(crane.transfer.pathForFile({} as File), "/dropped/file");

// Each function uses its own channel and never forwards more arguments than its definition has.
const args = ["a", "b", "c", "d", "e", "f"];
for (const [group, definitions] of Object.entries(contract)) {
  for (const [name, definition] of Object.entries(definitions)) {
    const fn = functions[group][name];
    invoked.length = 0;
    sent.length = 0;
    if (definition.kind === "event") {
      const received: unknown[][] = [];
      const unsubscribe = fn((...payload: unknown[]) => received.push(payload)) as () => void;
      listeners.get(definition.channel)?.({ sender: "never forwarded" }, "payload");
      assert.deepEqual(received, [["payload"]], `${group}.${name}`);
      unsubscribe();
      assert.equal(listeners.size, 0, `${group}.${name} must unsubscribe`);
      continue;
    }
    const result = await fn(...args);
    const message = [definition.channel, ...args.slice(0, definition.argCount)];
    if (definition.kind === "send") {
      assert.deepEqual([invoked, sent, result], [[], [message], undefined], `${group}.${name}`);
    } else {
      assert.deepEqual([invoked, sent], [[message], []], `${group}.${name}`);
      assert.deepEqual(result, definition.kind === "call" ? "reply" : reply, `${group}.${name}`);
    }
  }
}

// A failed call rejects with the code and message; an envelope call hands the failure over as it is.
reply = { ok: false, error: { code: "ENOENT", message: "file missing" } };
await assert.rejects(crane.fs.homeDir(), { name: "CraneError", code: "ENOENT", message: "file missing" });
assert.deepEqual(await crane.app.installUpdate("1.0.0"), reply);
