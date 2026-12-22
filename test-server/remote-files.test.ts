import type { ConnectProfile, ConnectionProtocol } from "../src/shared/sftp/sftp.types";
import { DAV_ROOT, FakeDav, davProfile } from "./stand-ins/webdav-server";
import { LOCAL_SFTP_SERVER, startSshServer } from "./stand-ins/ssh-server";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FakeS3 } from "./stand-ins/s3-bucket";
import { FakeSmb } from "./stand-ins/smb-share";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { SmbConnection } from "../src/main/services/smb/smb-client";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { locationFor } from "../src/main/services/s3/s3-path";
import { permissionsNote } from "../src/shared/sftp/sftp.utils";
import { randomBytes } from "node:crypto";
import { startFtpServer } from "./stand-ins/ftp-server";
import { tmpdir } from "node:os";

/**
 * The RemoteFiles contract (docs/remote-files.md), run against every protocol.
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

/** A server over a temp folder on this Mac. */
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
    noteSmbFailure: () => {},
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
    noteS3Failure: () => {},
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

const subjects: Subject[] = [
  { name: "SCP", protocol: "scp", links: "resolved", start: () => overDisk("scp", (home) => startSshServer(home)) },
  {
    name: "FTP",
    protocol: "ftp",
    links: "unresolved",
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
    let id: string;
    let folders = 0;

    beforeAll(async () => {
      server = await subject.start();
      files = new RemoteFiles(server.sessions);
      id = server.sessionId;
    });
    afterAll(() => server?.close());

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
    test.skipIf(!!subject.prefixFolders)("an unreadable folder is an error, but adds nothing to a larger total", async () => {
      const dir = await folder();
      await server.write(`${dir}/seen`, "1234");
      await files.mkdir(id, `${dir}/locked`);
      await server.write(`${dir}/locked/unseen`, "12345678");
      await server.lock!(`${dir}/locked`);
      expect(await code(files.list(id, `${dir}/locked`))).toBe("EACCES");
      expect(await code(files.folderSize(id, `${dir}/locked`))).toBe("EACCES");
      expect(await files.folderSize(id, dir)).toBe(4);
    });

    if (!subject.links) return;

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
