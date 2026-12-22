import { FakeSmb, statusError } from "./stand-ins/smb-share";
import {
  SmbConnection,
  isConnectivityError,
  normalizeSmbError,
  sharePath,
  smbConfigFromProfile,
} from "../src/main/services/smb/smb-client";
import { describe, expect, test } from "bun:test";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { EventEmitter } from "node:events";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { SmbEndpoint } from "../src/main/services/smb/smb-endpoint";

function smbLibraryError(statusName: string, name = "SmbError", message = statusName): Error {
  return Object.assign(new Error(message), { name, statusName, status: 1 });
}

function harness(): {
  fake: FakeSmb;
  connection: SmbConnection;
  socket: EventEmitter;
  failures: unknown[];
  sessions: SessionManager;
} {
  const fake = new FakeSmb();
  const socket = new EventEmitter();
  const connection = new SmbConnection(fake, "Public", socket);
  const failures: unknown[] = [];
  const sessions = {
    protocol: () => "smb",
    smbConnection: () => connection,
    noteSmbFailure: (_id: string, err: unknown) => failures.push(err),
  } as unknown as SessionManager;
  return { fake, connection, socket, failures, sessions };
}

function profile(overrides: Partial<ConnectProfile> = {}): ConnectProfile {
  return {
    protocol: "smb",
    host: "nas.local",
    port: 445,
    username: "crane",
    auth: { method: "password", password: "secret" },
    smb: { share: "Public" },
    ...overrides,
  };
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code;
  }
  return undefined;
}

describe("SMB paths and config", () => {
  test("pane paths map to share-prefixed library paths", () => {
    expect(sharePath("Public", "/")).toBe("Public");
    expect(sharePath("Public", "/a/b.txt")).toBe("Public/a/b.txt");
    expect(sharePath("Public", "//a/./c/../b/")).toBe("Public/a/b");
    expect(sharePath("Public", "/../../x")).toBe("Public/x");
    expect(code(() => sharePath("Public", "/a\\b"))).toBe("EINVAL");
  });

  test("config requires a share, a password, and a plain host", () => {
    expect(smbConfigFromProfile(profile({ smb: { share: "\\Public\\" } })).share).toBe("Public");
    expect(smbConfigFromProfile(profile({ port: 0 })).port).toBe(445);
    expect(code(() => smbConfigFromProfile(profile({ smb: { share: " " } })))).toBe("EINVAL");
    expect(code(() => smbConfigFromProfile(profile({ smb: { share: "a/b" } })))).toBe("EINVAL");
    expect(code(() => smbConfigFromProfile(profile({ host: "nas\\x" })))).toBe("EINVAL");
    expect(code(() => smbConfigFromProfile(profile({ auth: { method: "agent" } })))).toBe("EINVAL");
  });

  test("library errors become actionable errno codes", () => {
    const logon = normalizeSmbError(smbLibraryError("STATUS_LOGON_FAILURE", "SmbAuthError"));
    expect(logon.code).toBe("EAUTH");
    expect(logon.message).toContain("username, password, and domain");
    expect(normalizeSmbError(smbLibraryError("STATUS_BAD_NETWORK_NAME")).message).toContain("share was not found");
    expect(normalizeSmbError(smbLibraryError("STATUS_USER_SESSION_DELETED")).code).toBe("ECONNRESET");
    expect(normalizeSmbError(smbLibraryError("0x00000000", "SmbProtocolError", "connection closed")).code).toBe("ECONNRESET");
    expect(normalizeSmbError(smbLibraryError("STATUS_SOMETHING_ELSE")).code).toBe("STATUS_SOMETHING_ELSE");
    const passthrough = statusError("ENOENT");
    expect(normalizeSmbError(passthrough)).toBe(passthrough);
    expect(isConnectivityError(statusError("ECONNRESET"))).toBe(true);
    expect(isConnectivityError(statusError("EAUTH"))).toBe(false);
  });
});

describe("SmbConnection", () => {
  test("a request that never answers times out", async () => {
    const { connection } = harness();
    const pending = connection.run(() => new Promise<never>(() => {}), 10);
    await expect(pending).rejects.toMatchObject({ code: "ETIMEDOUT" });
  });

  test("a dropped socket fails in-flight requests and streams, then reports the drop", async () => {
    const { connection, socket } = harness();
    let dropped = false;
    connection.onClose(() => (dropped = true));
    const pending = connection.run(() => new Promise<never>(() => {}));
    const stream = connection.openWrite("/out.bin");
    const streamError = new Promise<Error>((resolve) => stream.once("error", resolve));
    socket.emit("close");
    await expect(pending).rejects.toMatchObject({ code: "ECONNRESET" });
    expect((await streamError).message).toBe("SMB connection lost");
    expect(dropped).toBe(true);
    await expect(connection.run((client) => client.stat("Public"))).rejects.toMatchObject({ code: "ENOTCONN" });
  });
});

describe("SMB file operations", () => {
  test("delete empties folders first, and a refused operation is reported to the session", async () => {
    const { fake, sessions, failures } = harness();
    fake.dirs.add("Public/d");
    fake.dirs.add("Public/d/e");
    fake.files.set("Public/d/e/f.txt", Buffer.from("x"));
    const service = new RemoteFiles(sessions);
    await service.remove("s1", "/d");
    expect(fake.calls.filter((call) => /^(rm|rmdir) /.test(call))).toEqual([
      "rm Public/d/e/f.txt",
      "rmdir Public/d/e",
      "rmdir Public/d",
    ]);
    expect(failures).toHaveLength(0);
    await expect(service.stat("s1", "/d")).rejects.toMatchObject({ code: "ENOENT" });
    expect(failures).toHaveLength(1);
  });
});

describe("SmbEndpoint", () => {
  test("creates parents, writes, and replaces on rename", async () => {
    const { fake, sessions } = harness();
    fake.files.set("Public/dest/file.txt", Buffer.from("old"));
    fake.dirs.add("Public/dest");
    const endpoint = new SmbEndpoint(sessions, "s1");
    await endpoint.mkdirp("/dest/sub/deeper");
    expect(fake.dirs.has("Public/dest/sub/deeper")).toBe(true);
    await expect(endpoint.mkdirp("/dest/file.txt")).rejects.toMatchObject({ code: "EEXIST" });

    const writer = await endpoint.createWriteStream("/dest/file.txt.part");
    await new Promise<void>((resolve, reject) =>
      writer.end(Buffer.from("new"), (err?: Error | null) => (err ? reject(err) : resolve())),
    );
    await endpoint.renameReplacing("/dest/file.txt.part", "/dest/file.txt");
    expect(fake.files.get("Public/dest/file.txt")?.toString()).toBe("new");
    expect(fake.calls).toContain("rename Public/dest/file.txt.part Public/dest/file.txt replace");

    const reader = await endpoint.createReadStream("/dest/file.txt");
    const chunks: Buffer[] = [];
    for await (const chunk of reader) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("new");

    await expect(endpoint.createReadStream("/dest/file.txt", { start: 1 })).rejects.toMatchObject({ code: "ENOTSUP" });
    const bounded = await endpoint.createReadStream("/dest/file.txt", { start: 0, end: 1 });
    const boundedChunks: Buffer[] = [];
    for await (const chunk of bounded) boundedChunks.push(chunk as Buffer);
    expect(Buffer.concat(boundedChunks).toString()).toBe("ne");
    expect(await endpoint.statOrNull("/nope")).toBeNull();
    await endpoint.removeFile("/nope");
    expect((await endpoint.listEntries("/dest")).map((entry) => [entry.name, entry.stat.isDir])).toEqual([
      ["sub", true],
      ["file.txt", false],
    ]);
  });

  test("an aborted read is destroyed", async () => {
    const { fake, sessions } = harness();
    fake.files.set("Public/a.bin", Buffer.alloc(4));
    const controller = new AbortController();
    const reader = await new SmbEndpoint(sessions, "s1").createReadStream("/a.bin", { signal: controller.signal });
    const failed = new Promise<Error>((resolve) => reader.once("error", resolve));
    controller.abort();
    expect((await failed).message).toBe("Transfer interrupted");
  });
});
