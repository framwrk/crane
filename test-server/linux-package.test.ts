import { appImagePath, linuxPackage, systemEnv } from "../src/main/services/linux-package";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const mount = "/tmp/.mount_Crane-abc";
const env = {
  APPDIR: mount,
  APPIMAGE: "/home/ana/Apps/Crane.AppImage",
  ARGV0: "./Crane.AppImage",
  OWD: "/home/ana/Apps",
  HOME: "/home/ana",
  PATH: `${mount}:${mount}/usr/sbin:/usr/local/bin:/usr/bin`,
  LD_LIBRARY_PATH: `${mount}/usr/lib`,
  XDG_DATA_DIRS: `${mount}/usr/share/::/usr/share`,
};

test.skipIf(process.platform === "win32")("another app's AppImage is never taken for Crane's own", () => {
  expect(appImagePath(env, `${mount}/crane`)).toBe(env.APPIMAGE);
  expect(appImagePath(env, "/opt/Crane/crane")).toBeNull();
  expect(appImagePath(env, `${mount}-other/crane`)).toBeNull();
  expect(appImagePath({}, "/opt/Crane/crane")).toBeNull();
});

test.skipIf(process.platform === "win32")("programs Crane starts don't get what AppImage added", () => {
  expect(systemEnv(env, `${mount}/crane`)).toEqual({
    HOME: "/home/ana",
    PATH: "/usr/local/bin:/usr/bin",
    XDG_DATA_DIRS: "/usr/share",
  });
  expect(systemEnv(env, "/opt/Crane/crane")).toEqual(env);
});

test("only a .deb install updates from a .deb", () => {
  const resources = mkdtempSync(join(tmpdir(), "crane-package-"));
  try {
    expect(linuxPackage(resources)).toBeNull();
    writeFileSync(join(resources, "package-type"), "deb");
    expect(linuxPackage(resources)).toBe("deb");
    writeFileSync(join(resources, "package-type"), "pacman");
    expect(linuxPackage(resources)).toBeNull();
  } finally {
    rmSync(resources, { recursive: true, force: true });
  }
});
