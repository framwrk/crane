/**
 * Ejects a drive that isn't there, in its own process. Scripts named `gio` and
 * `umount` come first in PATH and write down how they were called, so nothing
 * is ever really ejected.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock } from "bun:test";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

const bin = mkdtempSync(join(tmpdir(), "crane-eject-"));
const calls = join(bin, "calls");
const stick = { name: "USB STICK", path: "/run/media/ana/USB STICK", isRoot: false, removable: true };
process.env.PATH = `${bin}:${process.env.PATH}`;

mock.module("electron", () => ({ shell: {} }));
mock.module("../src/main/services/linux-mounts", () => ({ linuxVolumes: async () => [stick] }));

/**
 * `listed` is what the desktop says about the drive. The other two are the
 * error each command answers with, or "" when it succeeds.
 */
function answers(listed: string, gio: string, umount: string): void {
  writeFileSync(calls, "");
  const details = `Mount(0): USB STICK -> ${pathToFileURL(stick.path)}\n${listed}`;
  const list = `if [ "$2" = "-li" ]; then echo '${details}'; exit 0; fi\n`;
  for (const [name, error] of Object.entries({ gio, umount })) {
    const script = `#!/bin/sh\n${name === "gio" ? list : ""}echo "${name}: $*" >> '${calls}'\n${error ? `echo "${error}" >&2; exit 1` : "exit 0"}\n`;
    writeFileSync(join(bin, name), script, { mode: 0o700 });
  }
}

const { ejectVolume } = await import("../src/main/services/local-ops");

try {
  answers("can_unmount=1\ncan_eject=1", "", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `gio: mount --eject ${stick.path}\n`);

  // Asking for an eject here would never finish.
  answers("can_unmount=1\ncan_eject=0", "", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `gio: mount --unmount ${stick.path}\n`);

  answers("can_unmount=0\ncan_eject=0", "", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `umount: ${stick.path}\n`);

  answers("can_eject=1", "can't eject", "");
  await ejectVolume(stick.path);
  assert.equal(readFileSync(calls, "utf8"), `gio: mount --eject ${stick.path}\numount: ${stick.path}\n`);

  answers("can_eject=1", "gio: file:///run/media/ana/USB%20STICK: drive is busy", "target is busy");
  await assert.rejects(ejectVolume(stick.path), /^Error: Could not eject "USB STICK": drive is busy$/);
} finally {
  rmSync(bin, { recursive: true, force: true });
}
