import { expect, test } from "bun:test";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { homedir } from "node:os";
import { join } from "node:path";
import { localPath } from "../src/shared/path/path.utils";
import { resolveGoToPath } from "../src/renderer/src/lib/goto.utils";

test("resolveGoToPath expands ~ and ~/... on local panes via getHome", async () => {
  let homeCalls = 0;
  const getHome = async (): Promise<string> => {
    homeCalls++;
    return "/Users/crane";
  };

  expect(await resolveGoToPath("~", "local", getHome)).toBe("/Users/crane");
  expect(await resolveGoToPath("~/Documents", "local", getHome)).toBe("/Users/crane/Documents");
  expect(await resolveGoToPath("~/Documents/../Downloads", "local", getHome)).toBe("/Users/crane/Downloads");
  expect(homeCalls).toBe(3);

  // Absolute path does not need homeDir lookup
  expect(await resolveGoToPath("/var/log/", "local", getHome)).toBe("/var/log");
  expect(homeCalls).toBe(3);
});

test("resolveGoToPath does not expand local home on remote panes", async () => {
  let homeCalls = 0;
  const getHome = async (): Promise<string> => {
    homeCalls++;
    return "/Users/crane";
  };

  expect(await resolveGoToPath("~/Documents", "sftp", getHome)).toBe("~/Documents");
  expect(await resolveGoToPath("/srv/app/", "sftp", getHome)).toBe("/srv/app");
  expect(homeCalls).toBe(0);
});

test("SessionManager expands leading ~ in private keyPath before reading the key file", async () => {
  const manager = new SessionManager({
    verifyHostKey: async () => true,
    onStatus: () => {},
  });

  const missingRel = ".ssh/crane-q24-nonexistent-key-test";
  let caught: NodeJS.ErrnoException | null = null;
  try {
    await manager.connect({
      protocol: "sftp",
      host: "127.0.0.1",
      port: 22,
      username: "crane",
      auth: { method: "key", keyPath: `~/${missingRel}` },
    });
  } catch (err) {
    caught = err as NodeJS.ErrnoException;
  }

  expect(caught).not.toBeNull();
  expect(caught?.code).toBe("ENOENT");
  expect(caught?.path).toBe(localPath.fromNative(join(homedir(), missingRel)));
});
