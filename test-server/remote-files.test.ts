import type { ConnectProfile, ConnectionProtocol } from "../src/shared/sftp/sftp.types";
import { DAV_ROOT, FakeDav, davProfile } from "./stand-ins/webdav-server";
import { DirectoryComparisons, sessionSideResolver } from "../src/main/services/directory-comparison";
import { FTPError, FileType, type Client as FtpClient } from "basic-ftp";
import { LOCAL_SFTP_SERVER, startSshServer } from "./stand-ins/ssh-server";
import { type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isFtpRefusal, statFtpOrNull } from "../src/main/services/ftp/ftp-files";
import { FakeS3 } from "./stand-ins/s3-bucket";
import { FakeSmb } from "./stand-ins/smb-share";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { SmbConnection } from "../src/main/services/smb/smb-client";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { promises as fs } from "node:fs";
import { isWindows } from "../src/shared/platform/platform.utils";
import { join } from "node:path";
import { locationFor } from "../src/main/services/s3/s3-path";
import { permissionsNote } from "../src/shared/sftp/sftp.utils";
import { randomBytes } from "node:crypto";
import { startFtpServer } from "./stand-ins/ftp-server";
import { tmpdir } from "node:os";

/**
 * The remote file contract (docs/remote-files.md), run against every protocol,
 * for browsing and for the endpoint transfers and Compare Folders read through.
 * With CRANE_TEST_SERVERS=1 and the Docker servers running it also runs against
 * real SFTP, SCP, FTP and FTPS servers.
 */

/** A server with one empty folder to work in, and a way to change it that doesn't go through Crane. */
interface Server {
  sessions: SessionManager;
  sessionId: string;
  root: string;
  write(path: string, body: string): Promise<void>;
  link?(path: string, target: string): Promise<void>;
  /** Make a folder unreadable. */
  lock?(path: string): Promise<void>;
  close(): Promise<void>;
}

interface Subject {
  name: string;
  protocol: ConnectionProtocol;
  start(): Promise<Server>;
  /** Folders exist only as prefixes, so a missing one lists as empty and needs no parent. */
  prefixFolders?: boolean;
  links?: "resolved" | "unresolved";
  /** A folder can't be made unreadable there. */
  cannotLock?: boolean;
  /** The server refuses a protocol that otherwise allows changing permissions. */
  serverRefusesChmod?: boolean;
}

function code(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => "no error",
    (err: NodeJS.ErrnoException) => err.code ?? err.message,
  );
}

async function connect(profile: ConnectProfile): Promise<{ sessions: SessionManager; sessionId: string }> {
  const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
  const { sessionId } = await sessions.connect(profile);
  return { sessions, sessionId };
}

/** A server over a temp folder on this computer. */
async function overDisk(
  protocol: ConnectionProtocol,
  serve: (home: string) => Promise<{ port: number; close(): Promise<void> }>,
): Promise<Server> {
  const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-contract-")));
  const server = await serve(home);
  const session = await connect({
    protocol,
    host: "127.0.0.1",
    port: server.port,
    username: "crane",
    auth: { method: "password", password: "secret" },
    concurrency: 2,
  });
  const chrooted = protocol === "ftp";
  const disk = (path: string): string => (chrooted ? join(home, path) : path);
  const locked: string[] = [];
  return {
    ...session,
    root: chrooted ? "" : home,
    write: (path, body) => fs.writeFile(disk(path), body),
    link: (path, target) => fs.symlink(target, disk(path)),
    lock: async (path) => {
      locked.push(disk(path));
      await fs.chmod(disk(path), 0o000);
    },
    close: async () => {
      session.sessions.disconnectAll();
      await server.close();
      for (const path of locked) await fs.chmod(path, 0o755).catch(() => {});
      await fs.rm(home, { recursive: true, force: true });
    },
  };
}

async function webdav(): Promise<Server> {
  const dav = new FakeDav();
  await dav.start();
  const session = await connect(davProfile(dav.port));
  return {
    ...session,
    root: "",
    write: async (path, body) => void dav.files.set(DAV_ROOT + path, { body: Buffer.from(body), mtime: 1_700_000_000_000 }),
    lock: async (path) => void dav.locked.add(DAV_ROOT + path),
    close: async () => {
      session.sessions.disconnectAll();
      await dav.stop();
    },
  };
}

async function smb(): Promise<Server> {
  const share = new FakeSmb();
  const connection = new SmbConnection(share, "Public");
  const sessions = {
    protocol: () => "smb",
    smbConnection: () => connection,
    noteFailure: () => {},
  } as unknown as SessionManager;
  return {
    sessions,
    sessionId: "smb",
    root: "",
    write: async (path, body) => void share.files.set(`Public${path}`, Buffer.from(body)),
    lock: async (path) => void share.locked.add(`Public${path}`),
    close: async () => connection.close(),
  };
}

async function s3(): Promise<Server> {
  const client = new FakeS3();
  const sessions = {
    protocol: () => "s3",
    s3Session: () => ({ client, target: { bucket: "bucket", location: locationFor() } }),
    noteFailure: () => {},
  } as unknown as SessionManager;
  return {
    sessions,
    sessionId: "s3",
    root: "",
    write: async (path, body) => client.put(path.slice(1), body),
    close: async () => {},
  };
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** A Docker test server; files are prepared from inside its container. */
async function docker(protocol: "sftp" | "scp" | "ftp" | "ftps", port: number): Promise<Server> {
  const run = async (script: string, input = ""): Promise<void> => {
    const proc = Bun.spawn(["docker", "compose", "exec", "-T", "-u", "crane", protocol, "sh", "-c", script], {
      cwd: join(import.meta.dir, ".."),
      stdin: new Blob([input]),
      stdout: "ignore",
      stderr: "pipe",
    });
    const [err, exit] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (exit !== 0) throw new Error(`docker compose exec ${protocol} failed (${exit}): ${err}`);
  };
  const folder = `crane-contract-${randomBytes(4).toString("hex")}`;
  // FTP logins see /home/crane as "/".
  const root = protocol === "ftp" || protocol === "ftps" ? `/${folder}` : `/home/crane/${folder}`;
  const disk = (path: string): string => quote(`/home/crane/${folder}${path.slice(root.length)}`);
  await run(`mkdir ${disk(root)}`);
  const session = await connect({
    protocol,
    host: "127.0.0.1",
    port,
    username: "crane",
    auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
    concurrency: 1,
    ...(protocol === "ftps" ? { tlsRejectUnauthorized: false } : {}),
  });
  return {
    ...session,
    root,
    write: (path, body) => run(`cat > ${disk(path)}`, body),
    link: (path, target) => run(`ln -s ${quote(target)} ${disk(path)}`),
    lock: (path) => run(`chmod 000 ${disk(path)}`),
    close: async () => {
      session.sessions.disconnectAll();
      await run(`chmod -R u+rwX ${disk(root)} && rm -r ${disk(root)}`);
    },
  };
}

const scp: Subject = {
  name: "SCP",
  protocol: "scp",
  links: "resolved",
  start: () => overDisk("scp", (home) => startSshServer(home)),
};

// Windows has no /bin/sh for the SCP stand-in, and its disks have no folder modes or unprivileged file links.
const subjects: Subject[] = [
  ...(isWindows ? [] : [scp]),
  {
    name: "FTP",
    protocol: "ftp",
    links: isWindows ? undefined : "unresolved",
    cannotLock: isWindows,
    serverRefusesChmod: true,
    start: () => overDisk("ftp", (home) => startFtpServer(home)),
  },
  { name: "S3", protocol: "s3", prefixFolders: true, start: s3 },
  { name: "SMB", protocol: "smb", start: smb },
  { name: "WebDAV", protocol: "webdav", start: webdav },
];

if (LOCAL_SFTP_SERVER) {
  const sftpServer = LOCAL_SFTP_SERVER;
  subjects.unshift({
    name: "SFTP",
    protocol: "sftp",
    links: "resolved",
    start: () => overDisk("sftp", (home) => startSshServer(home, { sftpServer })),
  });
}

if (process.env.CRANE_TEST_SERVERS === "1") {
  const ports = {
    sftp: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222),
    scp: Number(process.env.CRANE_SCP_TEST_PORT ?? 2223),
    ftp: Number(process.env.CRANE_TEST_FTP_PORT ?? 2121),
    ftps: Number(process.env.CRANE_TEST_FTPS_PORT ?? 2122),
  };
  for (const protocol of ["sftp", "scp", "ftp", "ftps"] as const) {
    const overFtp = protocol === "ftp" || protocol === "ftps";
    subjects.push({
      name: `${protocol.toUpperCase()} on Docker`,
      protocol,
      links: overFtp ? "unresolved" : "resolved",
      serverRefusesChmod: overFtp,
      start: () => docker(protocol, ports[protocol]),
    });
  }
}

for (const subject of subjects) {
  describe(`RemoteFiles over ${subject.name}`, () => {
    let server: Server;
    let files: RemoteFiles;
    let endpoint: TransferEndpoint;
    let id: string;
    let folders = 0;

    beforeAll(async () => {
      server = await subject.start();
      files = new RemoteFiles(server.sessions);
      id = server.sessionId;
      endpoint = makeEndpoint(server.sessions, { kind: "sftp", sessionId: id });
    });
    afterAll(async () => {
      endpoint?.dispose();
      await server?.close();
    });

    /** A fresh folder for one test. */
    const folder = async (): Promise<string> => {
      const path = `${server.root}/case-${++folders}`;
      await files.mkdir(id, path);
      return path;
    };
    const names = async (path: string): Promise<string[]> =>
      (await files.list(id, path)).entries.map((entry) => entry.name).sort();

    test("lists files and folders with their paths, kinds and sizes", async () => {
      const dir = await folder();
      expect((await files.list(id, dir)).entries).toEqual([]);
      const odd = ["a b.txt", "it's #1.txt", "é ünïcode.txt", ".hidden"];
      for (const name of odd) await server.write(`${dir}/${name}`, name);
      await files.mkdir(id, `${dir}/sub`);

      const listing = await files.list(id, dir);
      expect(listing.path).toBe(dir);
      expect(listing.entries.map((e) => [e.name, e.path, e.kind, e.hidden]).sort()).toEqual(
        [
          ...odd.map((name) => [name, `${dir}/${name}`, "file", name === ".hidden"]),
          ["sub", `${dir}/sub`, "dir", false],
        ].sort(),
      );
      const sizes = new Map(listing.entries.map((e) => [e.name, e.size]));
      for (const name of odd) expect(sizes.get(name)).toBe(Buffer.byteLength(name));
    });

    test("listing or sizing a missing folder", async () => {
      const missing = `${await folder()}/missing`;
      if (subject.prefixFolders) {
        expect((await files.list(id, missing)).entries).toEqual([]);
        expect(await files.folderSize(id, missing)).toBe(0);
      } else {
        expect(await code(files.list(id, missing))).toBe("ENOENT");
        expect(await code(files.folderSize(id, missing))).toBe("ENOENT");
      }
    });

    test("describes one file or folder", async () => {
      const dir = await folder();
      await server.write(`${dir}/note.txt`, "hello");
      expect(await files.stat(id, `${dir}/note.txt`)).toMatchObject({
        name: "note.txt",
        path: `${dir}/note.txt`,
        kind: "file",
        size: 5,
      });
      expect(await files.stat(id, dir)).toMatchObject({ path: dir, kind: "dir" });
      expect(await code(files.stat(id, `${dir}/missing`))).toBe("ENOENT");
      expect(await files.stat(id, "/")).toMatchObject({ name: "/", path: "/", kind: "dir" });
    });

    test("reads the start of a file", async () => {
      const dir = await folder();
      const body = "0123456789".repeat(20_000);
      await server.write(`${dir}/big.txt`, body);
      expect((await files.readBytes(id, `${dir}/big.txt`, 12)).toString()).toBe("012345678901");
      expect((await files.readBytes(id, `${dir}/big.txt`, 1_000_000)).toString()).toBe(body);
      expect(await files.readBytes(id, `${dir}/big.txt`, 0)).toHaveLength(0);
      expect(await code(files.readBytes(id, `${dir}/missing`, 10))).toBe("ENOENT");
    });

    test("creates one folder, and only where nothing exists", async () => {
      const dir = await folder();
      await server.write(`${dir}/file`, "x");
      await files.mkdir(id, `${dir}/new`);
      expect(await names(dir)).toEqual(["file", "new"]);
      expect(await code(files.mkdir(id, `${dir}/new`))).toBe("EEXIST");
      expect(await code(files.mkdir(id, `${dir}/file`))).toBe("EEXIST");
      expect(await code(files.mkdir(id, `${dir}/no/parent`))).toBe(subject.prefixFolders ? "no error" : "ENOENT");
    });

    test("numbers untitled folders", async () => {
      const dir = await folder();
      expect(await files.mkdirUnique(id, dir)).toBe("untitled folder");
      expect(await files.mkdirUnique(id, dir)).toBe("untitled folder 2");
      expect(await names(dir)).toEqual(["untitled folder", "untitled folder 2"]);
    });

    test("renames files and folders without replacing anything", async () => {
      const dir = await folder();
      await server.write(`${dir}/a.txt`, "a");
      await server.write(`${dir}/b.txt`, "bb");
      await files.mkdir(id, `${dir}/old`);
      await server.write(`${dir}/old/inside.txt`, "inside");

      expect(await code(files.rename(id, `${dir}/a.txt`, `${dir}/b.txt`))).toBe("EEXIST");
      expect(await code(files.rename(id, `${dir}/a.txt`, `${dir}/old`))).toBe("EEXIST");
      expect((await files.readBytes(id, `${dir}/b.txt`, 10)).toString()).toBe("bb");
      expect(await code(files.rename(id, `${dir}/missing`, `${dir}/c.txt`))).toBe("ENOENT");
      expect(await code(files.rename(id, "/", `${dir}/c.txt`))).toBe("EINVAL");

      await files.rename(id, `${dir}/a.txt`, `${dir}/c.txt`);
      await files.rename(id, `${dir}/old`, `${dir}/new`);
      expect(await names(dir)).toEqual(["b.txt", "c.txt", "new"]);
      expect(await names(`${dir}/new`)).toEqual(["inside.txt"]);
    });

    test("deletes files and whole folders", async () => {
      const dir = await folder();
      await server.write(`${dir}/file`, "x");
      await files.mkdir(id, `${dir}/tree`);
      await files.mkdir(id, `${dir}/tree/sub`);
      await server.write(`${dir}/tree/one`, "1");
      await server.write(`${dir}/tree/sub/two`, "2");
      await files.mkdir(id, `${dir}/empty`);
      expect(await names(`${dir}/empty`)).toEqual([]);

      await files.remove(id, `${dir}/file`);
      await files.remove(id, `${dir}/tree`);
      await files.remove(id, `${dir}/empty`);
      expect(await names(dir)).toEqual([]);
      expect(await code(files.remove(id, `${dir}/file`))).toBe("ENOENT");
      expect(await code(files.remove(id, "/"))).toBe("EINVAL");
    });

    test("adds up a folder tree", async () => {
      const dir = await folder();
      expect(await files.folderSize(id, dir)).toBe(0);
      await files.mkdir(id, `${dir}/sub`);
      await server.write(`${dir}/one`, "1");
      await server.write(`${dir}/sub/three`, "333");
      expect(await files.folderSize(id, dir)).toBe(4);
    });

    test("changes permissions, or says it can't", async () => {
      const dir = await folder();
      await server.write(`${dir}/file`, "x");
      const change = files.chmod(id, `${dir}/file`, 0o640);
      const note = permissionsNote(subject.protocol);
      if (note) {
        await expect(change).rejects.toMatchObject({ code: "ENOTSUP", message: note });
      } else if (subject.serverRefusesChmod) {
        expect(await code(change)).toBe("ENOTSUP");
      } else {
        await change;
        expect((await files.stat(id, `${dir}/file`)).mode & 0o777).toBe(0o640);
        expect(await code(files.chmod(id, `${dir}/missing`, 0o640))).toBe("ENOENT");
      }
    });

    // Prefixes have no permissions of their own to take away.
    test.skipIf(!!subject.prefixFolders || !!subject.cannotLock)(
      "an unreadable folder is an error, but adds nothing to a larger total",
      async () => {
        const dir = await folder();
        await server.write(`${dir}/seen`, "1234");
        await files.mkdir(id, `${dir}/locked`);
        await server.write(`${dir}/locked/unseen`, "12345678");
        await server.lock!(`${dir}/locked`);
        expect(await code(files.list(id, `${dir}/locked`))).toBe("EACCES");
        expect(await code(files.folderSize(id, `${dir}/locked`))).toBe("EACCES");
        expect(await files.folderSize(id, dir)).toBe(4);
      },
    );

    test("transfers see the same files and folders as browsing", async () => {
      const dir = await folder();
      expect(await endpoint.listEntries(dir)).toEqual([]);
      await server.write(`${dir}/note.txt`, "hello");
      await files.mkdir(id, `${dir}/sub`);

      const seen = (await endpoint.listEntries(dir)).map(({ name, stat }) => ({ name, ...stat }));
      const shown = (await files.list(id, dir)).entries.map(({ name, kind, size, mtimeMs, mode }) => ({
        name,
        size,
        mtimeMs,
        mode,
        isDir: kind === "dir",
        isSymlink: false,
      }));
      const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name);
      expect(seen.sort(byName)).toEqual(shown.sort(byName));
      expect(await endpoint.statOrNull(`${dir}/note.txt`)).toMatchObject({ size: 5, isDir: false, isSymlink: false });
      expect(await endpoint.statOrNull(`${dir}/sub`)).toMatchObject({ isDir: true, isSymlink: false });
      expect(await endpoint.statOrNull("/")).toMatchObject({ isDir: true });
    });

    test("transfers tell a missing path from an empty one", async () => {
      const dir = await folder();
      expect(await endpoint.statOrNull(`${dir}/missing`)).toBeNull();
      expect(await endpoint.statOrNull(`${dir}/missing/deeper/file`)).toBeNull();
      if (subject.prefixFolders) expect(await endpoint.listEntries(`${dir}/missing`)).toEqual([]);
      else expect(await code(endpoint.listEntries(`${dir}/missing`))).toBe("ENOENT");
    });

    test.skipIf(!!subject.prefixFolders || !!subject.cannotLock)("transfers fail on an unreadable folder", async () => {
      const dir = await folder();
      await files.mkdir(id, `${dir}/locked`);
      await server.write(`${dir}/locked/unseen`, "12345678");
      await server.lock!(`${dir}/locked`);
      expect(await code(endpoint.listEntries(`${dir}/locked`))).toBe("EACCES");
      expect((await endpoint.listEntries(dir)).map((entry) => entry.name)).toEqual(["locked"]);
    });

    test("transfers create missing parents, and survive the folder being deleted", async () => {
      const dir = await folder();
      await endpoint.mkdirp(`${dir}/a/b`);
      await endpoint.mkdirp(`${dir}/a/b`);
      expect(await names(`${dir}/a`)).toEqual(["b"]);
      expect(await endpoint.listEntries(`${dir}/a/b`)).toEqual([]);
      await files.remove(id, `${dir}/a`);
      expect(await endpoint.statOrNull(`${dir}/a`)).toBeNull();
      expect(await endpoint.listEntries(dir)).toEqual([]);
    });

    if (!subject.links) return;

    test("transfers see links as links, at their own size", async () => {
      const dir = await folder();
      await server.write(`${dir}/file`, "0123456789".repeat(5));
      await server.link!(`${dir}/link`, "file");
      const own = { isSymlink: true, isDir: false, size: "file".length };
      expect((await endpoint.listEntries(dir)).find((entry) => entry.name === "link")?.stat).toMatchObject(own);
      expect(await endpoint.statOrNull(`${dir}/link`)).toMatchObject(own);
    });

    test("links show what they point to, and are never followed when sizing or deleting", async () => {
      const dir = await folder();
      await files.mkdir(id, `${dir}/target`);
      await server.write(`${dir}/target/keep.txt`, "0123456789".repeat(5));
      await files.mkdir(id, `${dir}/links`);
      const links = { "to-file": "../target/keep.txt", "to-dir": "../target", dangling: "nowhere" };
      for (const [name, target] of Object.entries(links)) await server.link!(`${dir}/links/${name}`, target);

      const listed = new Map((await files.list(id, `${dir}/links`)).entries.map((e) => [e.name, e]));
      expect([...listed.values()].map((e) => e.kind)).toEqual(["symlink", "symlink", "symlink"]);
      expect(listed.get("dangling")?.targetKind).toBe("unknown");
      if (subject.links === "resolved") {
        expect(listed.get("to-file")).toMatchObject({ targetKind: "file", size: 50 });
        expect(listed.get("to-dir")?.targetKind).toBe("dir");
        expect(await files.stat(id, `${dir}/links/to-file`)).toMatchObject({ kind: "symlink", targetKind: "file", size: 50 });
      } else {
        expect(listed.get("to-file")).toMatchObject({ targetKind: "unknown", size: links["to-file"].length });
      }
      expect((await files.readBytes(id, `${dir}/links/to-file`, 100)).length).toBe(50);

      expect(await files.folderSize(id, `${dir}/links`)).toBe(Object.values(links).join("").length);
      await files.remove(id, `${dir}/links`);
      expect(await names(dir)).toEqual(["target"]);
      expect(await names(`${dir}/target`)).toEqual(["keep.txt"]);
    });
  });
}

describe.skipIf(isWindows)("an unreadable folder over FTP", () => {
  /** `site/` with a page and a folder the server can't read, beside an empty local folder. */
  async function withSite(
    fn: (site: { sessions: SessionManager; sessionId: string; dest: string; commands: string[] }) => Promise<void>,
  ): Promise<void> {
    const home = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-ftp-site-")));
    const dest = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-ftp-dest-")));
    const locked = join(home, "site/private");
    await fs.mkdir(locked, { recursive: true });
    await fs.writeFile(join(home, "site/index.html"), "<h1>Hello</h1>");
    await fs.writeFile(join(locked, "secret.txt"), "hidden");
    await fs.chmod(locked, 0o000);
    const server = await startFtpServer(home);
    const { sessions, sessionId } = await connect({
      protocol: "ftp",
      host: "127.0.0.1",
      port: server.port,
      username: "crane",
      auth: { method: "password", password: "secret" },
      concurrency: 1,
    });
    try {
      await fn({ sessions, sessionId, dest, commands: server.commands });
    } finally {
      sessions.disconnectAll();
      await server.close();
      await fs.chmod(locked, 0o755);
      await fs.rm(home, { recursive: true, force: true });
      await fs.rm(dest, { recursive: true, force: true });
    }
  }

  test("fails the copy instead of arriving empty", async () => {
    await withSite(async ({ sessions, sessionId, dest }) => {
      const job = await new Promise<TransferJobSnapshot>((resolve) => {
        const queue = new TransferQueue(sessions, { onUpdate: () => {}, onConflict: () => {}, record: resolve });
        queue.enqueue({
          from: { kind: "sftp", sessionId },
          to: { kind: "local" },
          sourceBase: "/",
          destDir: dest,
          names: ["site"],
        });
      });
      expect(job.state).toBe("failed");
      expect(job.errors.map((error) => error.message).join()).toContain("Permission denied");
      expect(await fs.readdir(dest)).toEqual([]);
    });
  });

  test("shows as not allowed in Compare Folders", async () => {
    await withSite(async ({ sessions, sessionId, dest }) => {
      const comparisons = new DirectoryComparisons(sessionSideResolver(sessions));
      const started = await comparisons.start({
        source: { ref: { kind: "sftp", sessionId }, path: "/site" },
        destination: { ref: { kind: "local" }, path: dest },
      });
      if (!started.ok) throw new Error(started.message);
      const { comparisonId } = started.summary;
      while (comparisons.summary(comparisonId).status === "scanning") await Bun.sleep(5);
      const { entries } = comparisons.page(comparisonId, 0, 100);
      expect(entries.some((entry) => entry.reason === "permission-denied")).toBe(true);
    });
  });

  test("doesn't cost a new login", async () => {
    await withSite(async ({ sessions, sessionId, commands }) => {
      const endpoint = makeEndpoint(sessions, { kind: "sftp", sessionId });
      await endpoint.listEntries("/site");
      const logins = (): number => commands.filter((command) => command.startsWith("PASS")).length;
      const before = logins();
      for (let i = 0; i < 3; i++) expect(await code(endpoint.listEntries("/site/private"))).toBe("EACCES");
      expect((await endpoint.listEntries("/site")).map((entry) => entry.name).sort()).toEqual(["index.html", "private"]);
      expect(logins()).toBe(before);
    });
  });
});

test("an FTP refusal without a cause means missing only when a parent is missing", async () => {
  const refusal = new FTPError({ code: 550, message: "550 Failed to change directory." });
  const folder = (name: string): object => ({ name, type: FileType.Directory, isDirectory: true });
  const ftp = {
    list: async (path: string) => (path === "/" ? [folder("closed")] : []),
    cd: async () => {
      throw refusal;
    },
    sendIgnoringError: async () => {},
  } as unknown as FtpClient;
  expect(await statFtpOrNull(ftp, "/missing/file")).toBeNull();
  expect(await statFtpOrNull(ftp, "/missing/deeper/file")).toBeNull();
  expect(await code(statFtpOrNull(ftp, "/closed/file"))).toBe(550);
  expect(isFtpRefusal(refusal)).toBe(true);
  expect(isFtpRefusal(new FTPError({ code: 530, message: "530 Please login" }))).toBe(false);
  expect(isFtpRefusal(new FTPError({ code: 421, message: "421 Timeout" }))).toBe(false);
});
