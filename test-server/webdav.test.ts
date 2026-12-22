import { DAV_ROOT, FakeDav, davProfile } from "./stand-ins/webdav-server";
import {
  WebDavConnection,
  hrefFor,
  parseMultistatus,
  webdavConfigFromProfile,
} from "../src/main/services/webdav/webdav-client";
import { afterEach, describe, expect, test } from "bun:test";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { Readable } from "node:stream";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { WebDavEndpoint } from "../src/main/services/webdav/webdav-endpoint";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";

let dav: FakeDav | null = null;
let manager: SessionManager | null = null;

afterEach(async () => {
  manager?.disconnectAll();
  manager = null;
  await dav?.stop();
  dav = null;
});

async function connected(overrides: Partial<ConnectProfile> = {}): Promise<{
  fake: FakeDav;
  sessions: SessionManager;
  sessionId: string;
  initialPath: string;
}> {
  const fake = new FakeDav();
  await fake.start();
  dav = fake;
  const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
  manager = sessions;
  const { sessionId, initialPath } = await sessions.connect(davProfile(fake.port, overrides));
  return { fake, sessions, sessionId, initialPath };
}

describe("WebDAV paths and listings", () => {
  test("config takes the scheme from the protocol and keeps the server path decoded", () => {
    const config = webdavConfigFromProfile({
      ...davProfile(0),
      protocol: "webdavs",
      port: 0,
      webdav: { root: "/remote.php/dav/files/My%20Name/" },
    });
    expect(config).toMatchObject({ secure: true, port: 443, root: "/remote.php/dav/files/My Name" });
    expect(() => webdavConfigFromProfile({ ...davProfile(80), host: "https://cloud.example" })).toThrow(/without a scheme/);
  });

  test("request paths are percent-encoded per segment under the root", () => {
    expect(hrefFor("/dav/My Files", "/a#b/c d.txt")).toBe("/dav/My%20Files/a%23b/c%20d.txt");
    expect(hrefFor("", "/", true)).toBe("/");
    expect(hrefFor("/dav", "/", true)).toBe("/dav/");
  });

  test("multistatus parsing ignores namespace prefixes, failed propstats, and hrefs outside the root", () => {
    const xml =
      '<d:multistatus xmlns:d="DAV:"><d:response><d:href>https://h/dav/a%20b/</d:href><d:propstat><d:prop>' +
      "<d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>" +
      "<d:response><d:href>/dav/a%20b/f.txt</d:href><d:propstat><d:prop><d:resourcetype/>" +
      "<d:getcontentlength>12</d:getcontentlength><d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified>" +
      "</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>" +
      "<d:response><d:href>/elsewhere/x</d:href></d:response></d:multistatus>";
    expect(parseMultistatus(xml, "/dav")).toEqual([
      { path: "/a b", isDir: true, size: 0, mtimeMs: 0 },
      { path: "/a b/f.txt", isDir: false, size: 12, mtimeMs: 1_700_000_000_000 },
    ]);
    expect(() => parseMultistatus("<html>login</html>", "")).toThrow(/WebDAV server/);
  });
});

describe("WebDAV sessions", () => {
  test("wrong credentials fail the connect with a sign-in error", async () => {
    const fake = new FakeDav();
    await fake.start();
    dav = fake;
    manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const err = await manager
      .connect(davProfile(fake.port, { auth: { method: "password", password: "nope" } }))
      .catch((e: unknown) => e as NodeJS.ErrnoException);
    expect(err).toMatchObject({ code: "EAUTH" });
  });

  test("a missing start folder falls back to the server path, and nothing outside it is touched", async () => {
    const { fake, sessions, sessionId, initialPath } = await connected({ remotePath: "/missing" });
    expect(initialPath).toBe("/");
    const service = new RemoteFiles(sessions);
    await service.mkdir(sessionId, "/Photos 2024");
    expect(fake.dirs.has(`${DAV_ROOT}/Photos 2024`)).toBe(true);
    await service.rename(sessionId, "/Photos 2024", "/Photos");
    expect([...fake.dirs]).toEqual([DAV_ROOT, `${DAV_ROOT}/Photos`]);
    await service.remove(sessionId, "/Photos");
    expect([...fake.dirs]).toEqual([DAV_ROOT]);
  });

  test("the endpoint stages an upload, confirms it, and replaces the destination", async () => {
    const { fake, sessions, sessionId } = await connected();
    const endpoint = new WebDavEndpoint(sessions, sessionId);
    await endpoint.mkdirp("/a/b");
    expect(fake.dirs.has(`${DAV_ROOT}/a/b`)).toBe(true);
    fake.files.set(`${DAV_ROOT}/a/b/file.bin`, { body: Buffer.from("old"), mtime: 0 });

    const payload = Buffer.alloc(256 * 1024, 7);
    await pipeline(Readable.from([payload]), await endpoint.createWriteStream("/a/b/.file.bin.part"));
    await endpoint.renameReplacing("/a/b/.file.bin.part", "/a/b/file.bin");
    expect(fake.files.get(`${DAV_ROOT}/a/b/file.bin`)?.body.equals(payload)).toBe(true);
    expect((await endpoint.listEntries("/a/b")).map((entry) => entry.name)).toEqual(["file.bin"]);

    const chunks: Buffer[] = [];
    for await (const chunk of await endpoint.createReadStream("/a/b/file.bin", { end: 9 })) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).length).toBe(10);
    await endpoint.removeFile("/a/b/file.bin");
    await endpoint.removeFile("/a/b/file.bin");
    expect(await endpoint.statOrNull("/a/b/file.bin")).toBeNull();
  });

  test("a rejected upload fails the write stream instead of finishing", async () => {
    const { fake, sessions, sessionId } = await connected();
    fake.putStatus = 507;
    const endpoint = new WebDavEndpoint(sessions, sessionId);
    const upload = pipeline(Readable.from([Buffer.from("data")]), await endpoint.createWriteStream("/x.part"));
    await expect(upload).rejects.toMatchObject({ code: "ENOSPC" });
    expect(fake.files.size).toBe(0);
  });

  test("a request that never answers times out and closing fails what is in flight", async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const connection = new WebDavConnection(webdavConfigFromProfile(davProfile((server.address() as AddressInfo).port)));
    await expect(connection.request("PROPFIND", "/", { timeoutMs: 50 })).rejects.toMatchObject({ code: "ETIMEDOUT" });
    const pending = connection.request("PROPFIND", "/");
    await new Promise((resolve) => setTimeout(resolve, 20));
    connection.close();
    await expect(pending).rejects.toMatchObject({ code: "ENOTCONN" });
    await expect(connection.request("GET", "/")).rejects.toMatchObject({ code: "ENOTCONN" });
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
