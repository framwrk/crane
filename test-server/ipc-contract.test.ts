import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import type { IpcDefinition } from "../src/shared/ipc/ipc-definition";
import { ipcContract } from "../src/shared/ipc/ipc-contract";
import { join } from "node:path";

const mainDir = join(import.meta.dir, "..", "src", "main");
const mainSources = readdirSync(mainDir, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".ts"))
  .map((file) => ({ file, text: readFileSync(join(mainDir, file), "utf8") }));

const definitions = Object.entries(ipcContract).flatMap(([group, members]) =>
  Object.entries<IpcDefinition>(members).map(([name, definition]) => ({ path: `${group}.${name}`, definition })),
);

describe("IPC contract", () => {
  test("every channel is defined once", () => {
    const channels = definitions.map(({ definition }) => definition.channel);
    expect(channels.filter((channel, i) => channels.indexOf(channel) !== i)).toEqual([]);
  });

  test("every call and send has exactly one handler in main", () => {
    const handled = mainSources.flatMap(({ text }) =>
      [...text.matchAll(/\b(?:handle|handleEnvelope|handleSend|handleWindow)\(\s*ipcContract\.(\w+\.\w+)/g)].map((m) => m[1]),
    );
    const expected = definitions.filter(({ definition }) => definition.kind !== "event").map(({ path }) => path);
    expect(handled.sort()).toEqual(expected.sort());
  });

  test("main registers handlers only through src/main/ipc/handle.ts, which takes a definition", () => {
    const users = mainSources.filter(({ text }) => /\bipcMain\s*\./.test(text)).map(({ file }) => file);
    expect(users).toEqual([join("ipc", "handle.ts")]);
  });

  test("the preload exposes exactly the defined calls and events, each on its own channel", () => {
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "ipc-preload-check.ts")], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
  });
});
