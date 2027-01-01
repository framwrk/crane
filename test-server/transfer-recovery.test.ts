import type { ChildConfig, ChildSide, DoneMessage, QuitMessage, ReadyMessage } from "./transfer-recovery-child";
import { afterAll, describe, expect, test } from "bun:test";
import { promises as fs, mkdtempSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { RecoverableProtocol } from "../src/shared/transfer/transfer-recovery.types";
import { createHash } from "node:crypto";
import { localPath } from "../src/shared/path/path.utils";
import { tmpdir } from "node:os";

/**
 * Transfer recovery across real process restarts. Each scenario runs Crane's
 * queue in a child process over a database file in a temporary folder,
 * stops that process mid-copy with a normal quit or a forced kill, then
 * recovers the job in a second, new process with new session ids. The
 * test only ever stops the child it spawned, and only touches its own
 * temporary folders (and, with live servers, its own folder on each).
 *
 * Offline, every side is the local disk; a remote side is a saved favorite
 * in the record with simulated connections. With CRANE_TEST_SERVERS=1 the
 * live scenarios connect to the Docker test servers for real, filtered by
 * CRANE_RECOVERY_PROTOCOLS (comma separated; `bun run server:verify:transfers`
 * and `bun run test:scp` set both).
 */

const CHILD = join(import.meta.dir, "transfer-recovery-child.ts");
const REPO = join(import.meta.dir, "..");
const UNRELATED_PART = ".crane-00000000-0000-4000-8000-000000000000.crane-part";
const UNRELATED_BYTES = Buffer.from("someone else's partial file");
const KEEP_BYTES = Buffer.from("already here");
const SMALL = 64 * 1024;

const scratch = mkdtempSync(join(tmpdir(), "crane-transfer-recovery-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Random bytes, so a file copied from the wrong offset can never match by accident. */
function bytes(size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let offset = 0; offset < size; offset += 65536) {
    crypto.getRandomValues(out.subarray(offset, Math.min(size, offset + 65536)));
  }
  return out;
}

/** What a folder holds: every file's SHA-256 and every folder, by relative path. */
interface Contents {
  files: Map<string, string>;
  dirs: string[];
}

/** A folder the scenario reads or writes: the local disk, or a folder on a test server. */
interface Place {
  /** The path as the queue sees it. */
  path: string;
  write(rel: string, data: Buffer): Promise<void>;
  mkdir(rel: string): Promise<void>;
  contents(): Promise<Contents>;
  dispose(): Promise<void>;
}

function localPlace(path: string): Place {
  return {
    path,
    write: async (rel, data) => {
      await fs.mkdir(join(path, rel, ".."), { recursive: true });
      await fs.writeFile(join(path, rel), data);
    },
    mkdir: async (rel) => {
      await fs.mkdir(join(path, rel), { recursive: true });
    },
    contents: async () => {
      const files = new Map<string, string>();
      const dirs: string[] = [];
      const walk = async (at: string): Promise<void> => {
        for (const entry of await fs.readdir(at, { withFileTypes: true })) {
          const full = join(at, entry.name);
          const rel = localPath.fromNative(relative(path, full));
          if (entry.isDirectory()) {
            dirs.push(rel);
            await walk(full);
          } else files.set(rel, sha256(await fs.readFile(full)));
        }
      };
      await walk(path);
      return { files, dirs: dirs.sort() };
    },
    dispose: async () => {
      await fs.rm(path, { recursive: true, force: true });
    },
  };
}

interface Server {
  protocol: RecoverableProtocol;
  /** Compose service name. */
  service: string;
  port: number;
  /** Where the login lands, as the protocol names it. */
  home: string;
}

const SERVERS: Record<"sftp" | "scp" | "ftp" | "ftps", Server> = {
  sftp: { protocol: "sftp", service: "sftp", port: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222), home: "/home/crane" },
  scp: { protocol: "scp", service: "scp", port: Number(process.env.CRANE_SCP_TEST_PORT ?? 2223), home: "/home/crane" },
  ftp: { protocol: "ftp", service: "ftp", port: Number(process.env.CRANE_TEST_FTP_PORT ?? 2121), home: "" },
  ftps: { protocol: "ftps", service: "ftps", port: Number(process.env.CRANE_TEST_FTPS_PORT ?? 2122), home: "" },
};

/** Run a shell script as the server's user inside its container: an independent view of the server's disk. */
async function inContainer(service: string, script: string, input?: Buffer): Promise<string> {
  const proc = Bun.spawn(["docker", "compose", "exec", "-T", "-u", "crane", service, "sh", "-c", script], {
    cwd: REPO,
    stdin: input ? new Blob([new Uint8Array(input)]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`docker compose exec ${service} failed (${code}): ${err}`);
  return out;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function remotePlace(server: Server, name: string): Place {
  // FTP logins are chrooted to /home/crane; SSH logins see the real path.
  const onDisk = `/home/crane/${name}`;
  const at = (rel: string): string => quote(`${onDisk}/${rel}`);
  return {
    path: `${server.home}/${name}`,
    write: async (rel, data) => {
      await inContainer(server.service, `mkdir -p "$(dirname ${at(rel)})" && cat > ${at(rel)}`, data);
    },
    mkdir: async (rel) => {
      await inContainer(server.service, `mkdir -p ${at(rel)}`);
    },
    contents: async () => {
      const out = await inContainer(
        server.service,
        `cd ${quote(onDisk)} && find . -mindepth 1 -type d && echo --- && find . -type f -exec sha256sum {} +`,
      );
      const [dirPart, filePart] = out.split("---\n");
      const dirs = dirPart
        .split("\n")
        .filter(Boolean)
        .map((line) => line.replace(/^\.\//, ""))
        .sort();
      const files = new Map<string, string>();
      for (const line of filePart.split("\n").filter(Boolean)) {
        const [hash, path] = line.split(/ {2}/);
        files.set(path.replace(/^\.\//, ""), hash);
      }
      return { files, dirs };
    },
    dispose: async () => {
      await inContainer(server.service, `rm -rf ${quote(onDisk)}`).catch(() => {});
    },
  };
}

/** One spawned child and the tagged lines it prints. */
class Child {
  readonly proc: BunSubprocess;
  private lines: string[] = [];
  private waiters: (() => void)[] = [];
  private stderr = "";

  constructor(mode: "run" | "recover", configPath: string) {
    this.proc = Bun.spawn(["bun", CHILD, mode, configPath], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    void this.read();
    void new Response(this.proc.stderr).text().then((text) => (this.stderr = text));
  }

  private async read(): Promise<void> {
    const decoder = new TextDecoder();
    let pending = "";
    const reader = this.proc.stdout!.getReader();
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      pending += decoder.decode(chunk, { stream: true });
      const parts = pending.split("\n");
      pending = parts.pop()!;
      this.lines.push(...parts);
      for (const wake of this.waiters.splice(0)) wake();
    }
    for (const wake of this.waiters.splice(0)) wake();
  }

  /** The body of the next line tagged `tag`; any ERROR or FAILED line, or exit, fails. */
  async next<T>(tag: string, timeoutMs: number): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const line of this.lines) {
        const [head, ...rest] = line.split(" ");
        if (head === tag) return JSON.parse(rest.join(" ")) as T;
        if (head === "ERROR" || head === "FAILED") throw new Error(`Child ${head}: ${rest.join(" ")}\n${this.stderr}`);
      }
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        await Bun.sleep(50);
        throw new Error(`Child exited (${this.proc.exitCode ?? this.proc.signalCode}) before ${tag}\n${this.stderr}`);
      }
      if (Date.now() > deadline) {
        this.proc.kill("SIGKILL");
        throw new Error(`Timed out waiting for ${tag}\n${this.lines.join("\n")}\n${this.stderr}`);
      }
      await Promise.race([new Promise<void>((resolve) => this.waiters.push(resolve)), Bun.sleep(100)]);
    }
  }
}

type Ending = "quit" | "kill";

interface Scenario {
  name: string;
  ending: Ending;
  from: ChildSide;
  to: ChildSide;
  source: Place;
  dest: Place;
  /** Size of the file held in flight, and the first run's throttle. */
  bigBytes: number;
  rateBytesPerSec: number;
  timeoutMs: number;
}

function jobState(dbFile: string): string[] {
  const db = new Database(dbFile, { readonly: true });
  try {
    return (db.prepare("SELECT state FROM transfer_jobs").all() as { state: string }[]).map((row) => row.state);
  } finally {
    db.close();
  }
}

/** Partial files the record says the job owns. */
function recordedStaging(dbFile: string): string[] {
  const db = new Database(dbFile, { readonly: true });
  try {
    return (
      db.prepare("SELECT staging_path FROM transfer_job_files WHERE staging_path IS NOT NULL").all() as {
        staging_path: string;
      }[]
    ).map((row) => row.staging_path);
  } finally {
    db.close();
  }
}

/** Every value saved for the job, as text. */
function savedRecord(dbFile: string): string {
  const db = new Database(dbFile, { readonly: true });
  try {
    return JSON.stringify([
      db.prepare("SELECT * FROM transfer_jobs").all(),
      db.prepare("SELECT * FROM transfer_job_files").all(),
    ]);
  } finally {
    db.close();
  }
}

function partsIn(contents: Contents): string[] {
  return [...contents.files.keys()].filter((path) => path.endsWith(".crane-part")).sort();
}

const UNRELATED = [UNRELATED_PART, `other/${UNRELATED_PART}`];

/**
 * Copy one.txt, two.txt and tree/ (a large file, a nested file and an empty
 * folder), stop the process while tree/big.bin is in flight, then recover in
 * a new process and check both sides independently.
 */
async function runScenario(scenario: Scenario): Promise<void> {
  const { source, dest } = scenario;
  const big = bytes(scenario.bigBytes);
  const sourceFiles = new Map<string, Buffer>([
    ["one.txt", bytes(SMALL)],
    ["two.txt", bytes(SMALL)],
    ["tree/big.bin", big],
    ["tree/nested/three.txt", bytes(SMALL)],
  ]);
  for (const [rel, data] of sourceFiles) await source.write(rel, data);
  await source.mkdir("tree/empty");
  // Partial files that are not this job's: one beside its files, one in a folder it never touches.
  await dest.write(UNRELATED_PART, UNRELATED_BYTES);
  await dest.write(`other/${UNRELATED_PART}`, UNRELATED_BYTES);
  await dest.write("other/keep.txt", KEEP_BYTES);

  const dbFile = join(mkdtempSync(join(scratch, "profile-")), "crane.db");
  const config: ChildConfig = {
    dbFile,
    from: scenario.from,
    to: scenario.to,
    sourceBase: source.path,
    destDir: dest.path,
    names: ["one.txt", "two.txt", "tree"],
    rateBytesPerSec: scenario.rateBytesPerSec,
    holdFile: "tree/big.bin",
    minDoneFiles: 2,
    minDoneBytes: 2 * SMALL + 128 * 1024,
  };
  const configPath = join(scratch, `${crypto.randomUUID()}.json`);
  await fs.writeFile(configPath, JSON.stringify(config));

  // First launch: copy until tree/big.bin is in flight, then quit or kill.
  const first = new Child("run", configPath);
  const ready = await first.next<ReadyMessage>("READY", scenario.timeoutMs);
  expect(ready.pid).toBe(first.proc.pid);
  if (scenario.ending === "quit") {
    first.proc.stdin!.write("quit\n");
    await first.proc.stdin!.flush();
    const quit = await first.next<QuitMessage>("QUIT", scenario.timeoutMs);
    expect(quit).toEqual({ timedOut: false, remaining: 0, suspended: 1 });
    expect(await first.proc.exited).toBe(0);
    expect(jobState(dbFile)).toEqual(["suspended"]);
    // Quit removes the job's partial files before exiting.
    expect(partsIn(await dest.contents())).toEqual([...UNRELATED].sort());
  } else {
    // Only ever the child this test spawned.
    first.proc.kill("SIGKILL");
    await first.proc.exited;
    expect(first.proc.signalCode).toBe("SIGKILL");
    // Nothing ran at exit: the record still says active.
    expect(jobState(dbFile)).toEqual(["active"]);
    if (scenario.to.kind === "local") {
      // The killed copy left its own partial files behind, each one recorded.
      const stale = partsIn(await dest.contents()).filter((path) => !UNRELATED.includes(path));
      expect(stale.length).toBeGreaterThanOrEqual(1);
      const recorded = recordedStaging(dbFile).map((path) => localPath.fromNative(relative(dest.path, path)));
      for (const path of stale) expect(recorded).toContain(path);
      // A recorded path may have no file: the record is saved before the file
      // is created, and kept until after a committed file is renamed. Recovery
      // removes only staging files that exist.
      for (const path of recorded) expect(path).toMatch(/^(tree\/(nested\/)?)?\.crane-[0-9a-f-]{36}\.crane-part$/);
      expect(stale).toContainEqual(expect.stringMatching(/^tree\/\.crane-[0-9a-f-]{36}\.crane-part$/));
      expect(stale[0]).toMatch(/^tree\/\.crane-[0-9a-f-]{36}\.crane-part$/);
    }
  }

  // The record names favorites, never the first process's sessions.
  const saved = savedRecord(dbFile);
  for (const id of ready.sessions) expect(saved).not.toContain(`"${id}"`);

  // Second launch: review over new connections, resume, settle.
  const second = new Child("recover", configPath);
  const done = await second.next<DoneMessage>("DONE", scenario.timeoutMs);
  expect(await second.proc.exited).toBe(0);
  expect(done.errors).toEqual([]);
  expect(done.state).toBe("completed");
  expect(done.interrupted).toBe(1);
  expect(done.interruptedAfter).toBe(0);
  expect(done.review.retainFiles).toBeGreaterThanOrEqual(2);
  expect(done.review.copyFiles).toBeGreaterThanOrEqual(1);
  expect(done.review.retainFiles + done.review.copyFiles).toBe(sourceFiles.size);
  expect(done.review.decideFiles).toBe(0);
  if (scenario.ending === "kill") expect(done.review.staleStagingFiles).toBeGreaterThanOrEqual(1);
  else expect(done.review.staleStagingFiles).toBe(0);

  // New process, new sessions: one per distinct favorite, none reused, all closed after.
  const favorites = new Set(
    [scenario.from, scenario.to].flatMap((side) => (side.kind === "favorite" ? [side.favorite.id] : [])),
  );
  expect(ready.sessions).toHaveLength(favorites.size);
  expect(done.sessions).toHaveLength(favorites.size);
  for (const id of done.sessions) expect(ready.sessions).not.toContain(id);
  expect([...new Set(done.disconnected)].sort()).toEqual([...done.sessions].sort());
  expect(jobState(dbFile)).toEqual([]);

  // Check the destination ourselves: every file, every folder, nothing extra.
  const expected = new Map<string, string>([
    [UNRELATED_PART, sha256(UNRELATED_BYTES)],
    [`other/${UNRELATED_PART}`, sha256(UNRELATED_BYTES)],
    ["other/keep.txt", sha256(KEEP_BYTES)],
  ]);
  for (const [rel, data] of sourceFiles) expected.set(rel, sha256(data));
  const after = await dest.contents();
  expect(Object.fromEntries([...after.files].sort())).toEqual(Object.fromEntries([...expected].sort()));
  expect(after.dirs).toEqual(["other", "tree", "tree/empty", "tree/nested"]);
  // The source is never written to.
  const sourceAfter = await source.contents();
  expect(sourceAfter.files.get("tree/big.bin")).toBe(sha256(big));
  expect(partsIn(sourceAfter)).toEqual([]);
}

function favorite(id: string, protocol: RecoverableProtocol, host: string, port: number): Favorite {
  return {
    id,
    name: id,
    protocol,
    host,
    port,
    username: "crane",
    authMethod: "password",
    secretStored: true,
    ...(protocol === "ftps" ? { tlsRejectUnauthorized: false } : {}),
    colorLabel: "none",
    sortOrder: 0,
    createdAt: 1,
  };
}

function profileOf(fav: Favorite): ConnectProfile {
  return {
    protocol: fav.protocol,
    host: fav.host,
    port: fav.port,
    username: fav.username,
    auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
    concurrency: 1,
    ...(fav.protocol === "ftps" ? { tlsRejectUnauthorized: false } : {}),
  };
}

/** A saved favorite whose bytes live on the local disk; connections are simulated. */
function fakeRemote(id: string, protocol: RecoverableProtocol): ChildSide {
  const fav = favorite(id, protocol, `${id}.example.test`, protocol === "ftp" || protocol === "ftps" ? 21 : 22);
  return { kind: "favorite", favorite: fav, profile: profileOf(fav), fake: true };
}

const LOCAL: ChildSide = { kind: "local" };

function offline(name: string, ending: Ending, from: ChildSide, to: ChildSide): void {
  test(
    name,
    async () => {
      const root = mkdtempSync(join(scratch, "case-"));
      await runScenario({
        name,
        ending,
        from,
        to,
        source: localPlace(join(root, "src")),
        dest: localPlace(join(root, "dest")),
        bigBytes: 4 * 1024 * 1024,
        rateBytesPerSec: 1024 * 1024,
        timeoutMs: 20_000,
      });
    },
    60_000,
  );
}

describe("recovery in a new process, offline", () => {
  offline("local to local, after a normal quit", "quit", LOCAL, LOCAL);
  offline("local to local, after a forced kill", "kill", LOCAL, LOCAL);
  offline("upload to a saved favorite, after a forced kill", "kill", LOCAL, fakeRemote("fav-dest", "sftp"));
  offline("download from a saved favorite, after a normal quit", "quit", fakeRemote("fav-src", "ftps"), LOCAL);
  offline(
    "remote to remote between two favorites, after a forced kill",
    "kill",
    fakeRemote("fav-a", "scp"),
    fakeRemote("fav-b", "ftp"),
  );
  offline(
    "remote to remote within one favorite, after a normal quit",
    "quit",
    fakeRemote("fav-same", "sftp"),
    fakeRemote("fav-same", "sftp"),
  );
});

// Live scenarios against the Docker test servers.
const enabled = process.env.CRANE_TEST_SERVERS === "1";
const protocols = new Set((process.env.CRANE_RECOVERY_PROTOCOLS ?? "sftp,ftp,ftps").split(",").filter(Boolean));

type Where = "local" | keyof typeof SERVERS;

function live(ending: Ending, fromWhere: Where, toWhere: Where): void {
  const needs = [fromWhere, toWhere].filter((where) => where !== "local");
  const name = `${fromWhere} to ${toWhere}, after a ${ending === "quit" ? "normal quit" : "forced kill"}`;
  const run = enabled && needs.every((where) => protocols.has(where)) ? test : test.skip;
  run(
    name,
    async () => {
      const root = mkdtempSync(join(scratch, "live-"));
      const folder = `.crane-recovery-${crypto.randomUUID()}`;
      const side = (where: Where, role: string): { side: ChildSide; place: Place } => {
        if (where === "local") return { side: LOCAL, place: localPlace(join(root, role)) };
        const server = SERVERS[where];
        const fav = favorite(`live-${where}`, server.protocol, "127.0.0.1", server.port);
        return {
          side: { kind: "favorite", favorite: fav, profile: profileOf(fav) },
          place: remotePlace(server, `${folder}-${role}`),
        };
      };
      const from = side(fromWhere, "src");
      const to = side(toWhere, "dest");
      try {
        await runScenario({
          name,
          ending,
          from: from.side,
          to: to.side,
          source: from.place,
          dest: to.place,
          bigBytes: 8 * 1024 * 1024,
          rateBytesPerSec: 1024 * 1024,
          timeoutMs: 90_000,
        });
      } finally {
        await from.place.dispose();
        await to.place.dispose();
      }
    },
    240_000,
  );
}

describe("recovery in a new process, live servers", () => {
  live("quit", "local", "sftp");
  live("kill", "sftp", "local");
  live("kill", "local", "ftp");
  live("quit", "ftp", "local");
  live("quit", "local", "ftps");
  live("kill", "ftps", "local");
  live("kill", "local", "scp");
  live("quit", "scp", "local");
  live("quit", "sftp", "ftp");
  live("kill", "ftps", "sftp");
  live("kill", "ftp", "ftps");
  live("kill", "scp", "scp");
  live("quit", "scp", "scp");
});
