/**
 * Ejects a drive that isn't there, in its own process. Scripts named `gio` and
 * `umount` come first in PATH and write down how they were called, so nothing
 * is ever really ejected.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "bun:test";
import { tmpdir } from "node:os";

const bin = mkdtempSync(join(tmpdir(), "crane-eject-"));
const calls = join(bin, "calls");
const stick = { name: "USB STICK", path: "/run/media/ana/USB STICK", isRoot: false, removable: true };
process.env.PATH = `${bin}:${process.env.PATH}`;

mock.module("electron", () => ({ shell: {} }));
mock.module("../src/main/services/linux-mounts", () => ({ linuxVolumes: async () => [stick] }));

/** Each command answers with an error message, or succeeds when it is empty. */
function answers(gio: string, umount: string): void {
  writeFileSync(calls, "");
  for (const [name, error] of Object.entries({ gio, umount })) {
    const script = `#!/bin/sh\necho "${name}: $*" >> '${calls}'\n${error ? `echo "${error}" >&2; exit 1` : "exit 0"}\n`;
    writeFileSync(join(bin, name), script, { mode: 0o700 });
  }
}

const { ejectVolume } = await import("../src/main/services/local-ops");

try {
  answers("", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `gio: mount --eject ${stick.path}\n`);

  answers("can't eject", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `gio: mount --eject ${stick.path}\numount: ${stick.path}\n`);

  answers("drive is busy", "target is busy");
  await assert.rejects(ejectVolume(stick.path), /^Error: Could not eject "USB STICK": drive is busy$/);
} finally {
  rmSync(bin, { recursive: true, force: true });
}
