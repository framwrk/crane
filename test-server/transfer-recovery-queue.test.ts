import type { EndpointRef, TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import type { JournalEndpoint, JournalFileState } from "../src/shared/transfer/transfer-recovery.types";
import {
  type RecoveryDecision,
  type RecoveryDeps,
  type RecoveryReview,
  reconcileRecoveredJob,
  resumeRecoveredJob,
} from "../src/main/services/transfer/transfer-recovery";
import { type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { TransferJournal, TransferJournalError } from "../src/main/services/transfer/transfer-journal";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, promises as fs, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { RecoverySessions } from "../src/main/services/transfer/transfer-recovery-endpoint";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { initializeDatabase } from "../src/main/services/database-schema";
import { localPath } from "../src/shared/path/path.utils";
import { openTestDatabase } from "./test-database";
import { tmpdir } from "node:os";

// Paths in the form the app uses, so they compare equal to what it reports on any OS.
const { join } = localPath;

/**
 * Journaled queue transitions and restart recovery. A "crash" freezes the
 * process at one point: from then on no journal write commits and no endpoint
 * call returns, exactly as if the process had died there. Recovery then runs
 * in a fresh queue over a new database connection, as after a relaunch.
 */

const TERMINAL = ["completed", "failed", "canceled"];
const LOCAL: JournalEndpoint = { kind: "local" };
const LOCAL_REF: EndpointRef = { kind: "local" };
const UNRELATED_PART = ".crane-00000000-0000-4000-8000-000000000000.crane-part";
const never = <T>(): Promise<T> => new Promise<T>(() => {});

const queueSessions = { status: () => "connected", transferConcurrency: () => 1 } as unknown as SessionManager;
const local = makeEndpoint(queueSessions, LOCAL_REF);

let dir: string;
let dbFile: string;
let src: string;
let dest: string;
let favorites: Favorite[];
let profiles: Map<string, ConnectProfile>;
const directory = { listFavorites: () => favorites.map((favorite) => ({ ...favorite })) };
const recoverySessions: RecoverySessions = {
  status: (id) => (profiles.has(id) ? "connected" : "disconnected"),
  profileOf: (id) => {
    const profile = profiles.get(id);
    if (!profile) throw new Error("Session not found");
    return structuredClone(profile);
  },
};

type Verdict = "fail" | "crash" | undefined;

/** Process-wide failure state of one simulated run. */
class Faults {
  crashed = false;
  /** Decides, per statement run, whether a journal write fails or crashes the process. */
  rule: (sql: string, args: unknown[]) => Verdict = () => undefined;
  private onCrash: (() => void)[] = [];
  readonly crash = new Promise<void>((resolve) => this.onCrash.push(resolve));
  writes: { sql: string; args: unknown[] }[] = [];

  trip(): void {
    this.crashed = true;
    for (const fire of this.onCrash.splice(0)) fire();
  }
}

/** A database whose statement runs fail on demand; reads and transactions stay real. */
function faultyDb(real: Database.Database, faults: Faults): Database.Database {
  return new Proxy(real, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(stmt, prop) {
              if (prop === "run") {
                return (...args: unknown[]) => {
                  const verdict = faults.crashed ? "fail" : faults.rule(sql, args);
                  if (verdict === "crash") faults.trip();
                  if (verdict) throw new Error("disk I/O error");
                  faults.writes.push({ sql, args });
                  return stmt.run(...args);
                };
              }
              const value = Reflect.get(stmt, prop);
              return typeof value === "function" ? value.bind(stmt) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface Points {
  /** Called as the staging file is created; return true to crash after a partial write. */
  onStage?: (path: string) => boolean;
  beforeRename?: (finalPath: string) => boolean;
  afterRename?: (finalPath: string) => boolean;
  onRemove?: (path: string) => boolean;
  onRead?: (path: string) => Promise<void> | void;
}

interface Calls {
  writes: string[];
  renames: string[];
  removes: string[];
  /** Staging files created or renames attempted without the journal record that must precede them. */
  unrecorded: string[];
}

const newCalls = (): Calls => ({ writes: [], renames: [], removes: [], unrecorded: [] });

/** Whether the database (as committed right now) records this staging path in this state. */
function recorded(db: Database.Database, state: JournalFileState, stagingPath: string, finalPath?: string): boolean {
  const row = db
    .prepare("SELECT final_path FROM transfer_job_files WHERE state = ? AND staging_path = ?")
    .get(state, stagingPath) as { final_path: string | null } | undefined;
  return row !== undefined && (finalPath === undefined || row.final_path === finalPath);
}

/** The local endpoint, frozen after a crash and instrumented at the crash points. */
function crashable(faults: Faults, db: Database.Database, points: Points = {}, calls: Calls = newCalls()): TransferEndpoint {
  const guard =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> =>
      faults.crashed ? never<R>() : fn(...args);
  return {
    supportsRanges: local.supportsRanges,
    statOrNull: guard((p: string) => local.statOrNull(p)),
    listEntries: guard((d: string) => local.listEntries(d)),
    mkdirp: guard((p: string) => local.mkdirp(p)),
    createReadStream: guard(async (p, options) => {
      await points.onRead?.(p);
      return local.createReadStream(p, options);
    }),
    createWriteStream: guard(async (p, mode, options) => {
      calls.writes.push(p);
      if (!recorded(db, "copying", p)) calls.unrecorded.push(`write ${p}`);
      if (points.onStage?.(p)) {
        await fs.writeFile(p, "partial");
        faults.trip();
        return never();
      }
      return local.createWriteStream(p, mode, options);
    }),
    setMeta: guard((p, meta) => local.setMeta(p, meta)),
    renameReplacing: guard(async (from, to, options) => {
      calls.renames.push(to);
      if (!recorded(db, "commitIntent", from, to)) calls.unrecorded.push(`rename ${to}`);
      if (points.beforeRename?.(to)) {
        faults.trip();
        return never();
      }
      await local.renameReplacing(from, to, options);
      if (points.afterRename?.(to)) {
        faults.trip();
        return never();
      }
    }),
    removeFile: guard(async (p: string) => {
      calls.removes.push(p);
      if (points.onRemove?.(p)) {
        faults.trip();
        return never();
      }
      return local.removeFile(p);
    }),
    dispose: () => {},
  };
}

/** Closed after each test: Windows cannot delete a file that is open. */
const openDbs: Database.Database[] = [];

function openDb(): Database.Database {
  const db = openTestDatabase(dbFile);
  openDbs.push(db);
  initializeDatabase(db);
  return db;
}

interface Run {
  queue: TransferQueue;
  journal: TransferJournal;
  db: Database.Database;
  faults: Faults;
  calls: Calls;
  updates: TransferJobSnapshot[];
}

function startRun(points: Points = {}, rule?: Faults["rule"]): Run {
  const faults = new Faults();
  if (rule) faults.rule = rule;
  const db = openDb();
  const journal = new TransferJournal(faultyDb(db, faults), directory);
  const calls = newCalls();
  const endpoint = crashable(faults, db, points, calls);
  const updates: TransferJobSnapshot[] = [];
  const queue: TransferQueue = new TransferQueue(
    queueSessions,
    {
      onUpdate: (snapshot) => updates.push(snapshot),
      onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
    },
    1,
    () => endpoint,
    () => ({ stallTimeoutMs: 30_000 }),
    undefined,
    journal,
  );
  return { queue, journal, db, faults, calls, updates };
}

function request(names = ["a"]): TransferRequest {
  return { from: LOCAL_REF, to: LOCAL_REF, sourceBase: src, destDir: dest, names };
}

async function settle(queue: TransferQueue, id: string, timeoutMs = 10_000): Promise<TransferJobSnapshot> {
  const started = Date.now();
  for (;;) {
    const snapshot = queue.snapshots().find((job) => job.id === id);
    if (snapshot && TERMINAL.includes(snapshot.state) && queue.activeCount() === 0) return snapshot;
    if (Date.now() - started > timeoutMs) throw new Error(`Job ${id} did not settle (${snapshot?.state})`);
    await Bun.sleep(5);
  }
}

/** Wait for the crash, then release the frozen job's timers. Nothing it does afterwards has any effect. */
async function crashed(run: Run, id: string): Promise<void> {
  await Promise.race([
    run.faults.crash,
    Bun.sleep(10_000).then(() => {
      throw new Error("The crash point was never reached");
    }),
  ]);
  run.queue.cancel(id);
  run.db.close();
}

function fileStates(db: Database.Database): Record<string, { state: JournalFileState; staging: string | null }> {
  const rows = db.prepare("SELECT rel_path, state, staging_path FROM transfer_job_files WHERE kind = 'file'").all() as {
    rel_path: string;
    state: JournalFileState;
    staging_path: string | null;
  }[];
  return Object.fromEntries(rows.map((row) => [row.rel_path, { state: row.state, staging: row.staging_path }]));
}

interface Restarted {
  db: Database.Database;
  journal: TransferJournal;
  queue: TransferQueue;
  deps: RecoveryDeps & { queue: TransferQueue };
}

/** A new process: fresh database connection, journal, queue and endpoints. */
function restart(endpoint: TransferEndpoint = local): Restarted {
  const db = openDb();
  const journal = new TransferJournal(db, directory);
  const queue: TransferQueue = new TransferQueue(
    queueSessions,
    { onUpdate: () => {}, onConflict: () => {} },
    1,
    () => endpoint,
    () => ({}),
    undefined,
    journal,
  );
  return {
    db,
    journal,
    queue,
    deps: { journal, favorites: directory, sessions: recoverySessions, openEndpoint: () => endpoint, queue },
  };
}

function onlyJobId(journal: TransferJournal): string {
  const listed = journal.listInterrupted();
  expect(listed).toHaveLength(1);
  return listed[0].id;
}

async function review(after: Restarted, id: string, refs = { from: LOCAL_REF, to: LOCAL_REF }): Promise<RecoveryReview> {
  const result = await reconcileRecoveredJob(after.deps, id, refs, new AbortController().signal);
  if (!result.ok) throw new Error(`Review failed: ${JSON.stringify(result.failure)}`);
  return result.review;
}

async function resume(
  after: Restarted,
  reviewed: RecoveryReview,
  decisions: [string, RecoveryDecision][] = [],
): Promise<TransferJobSnapshot> {
  const id = resumeRecoveredJob(after.deps, reviewed, new Map(decisions));
  return settle(after.queue, id);
}

async function expectCopied(relPaths: string[]): Promise<void> {
  for (const relPath of relPaths) {
    expect(await fs.readFile(join(dest, relPath), "utf8")).toBe(await fs.readFile(join(src, relPath), "utf8"));
  }
}

/** Every `.crane-part` left in the destination, relative to it. */
async function stagingFiles(): Promise<string[]> {
  return (await regularFiles()).filter((path) => path.endsWith(".crane-part"));
}

/** Every regular file in the destination, relative to it. */
async function regularFiles(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (path: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(path, entry.name), child);
      else if (entry.isFile()) found.push(child);
    }
  };
  await walk(dest, "");
  return found.sort();
}

const TARGET = "a/first/one.txt";
const FILES = [TARGET, "a/sub/two.txt", "a/three.txt"];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "crane-recovery-queue-"));
  dbFile = join(dir, "crane.db");
  src = join(dir, "src");
  dest = join(dir, "dest");
  favorites = [];
  profiles = new Map();
  await fs.mkdir(join(src, "a", "sub"), { recursive: true });
  await fs.mkdir(join(src, "a", "first"));
  await fs.mkdir(join(src, "a", "empty"));
  await fs.mkdir(dest);
  await fs.writeFile(join(src, TARGET), "first file ".repeat(200));
  await fs.writeFile(join(src, "a/sub/two.txt"), "second file ".repeat(300));
  await fs.writeFile(join(src, "a/three.txt"), "third file ".repeat(400));
  // Looks exactly like a staging file but no job recorded it: never removed.
  await fs.writeFile(join(dest, UNRELATED_PART), "someone else's partial file");
});

afterEach(() => {
  for (const db of openDbs.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const isFileUpdate = (sql: string): boolean => sql.startsWith("UPDATE transfer_job_files SET state");
const inTarget = (path: string): boolean => path.startsWith(join(dest, "a/first") + "/");
const at =
  (state: JournalFileState): Faults["rule"] =>
  (sql, args) =>
    isFileUpdate(sql) && args[0] === state && args.at(-1) === TARGET ? "crash" : undefined;
/** Crash at the first journal write after the target's completion was committed. */
const afterTargetCompleted = (): Faults["rule"] => {
  let done = false;
  return (sql, args) => {
    if (!sql.startsWith("UPDATE transfer_j")) return undefined;
    if (done) return "crash";
    // Flip after the synchronous transaction, so the completion itself commits.
    if (isFileUpdate(sql) && args[0] === "completed" && args.at(-1) === TARGET) queueMicrotask(() => (done = true));
    return undefined;
  };
};

describe("journal writes are required", () => {
  const cases: { name: string; rule: Faults["rule"]; dirsCreated: boolean }[] = [
    {
      name: "creating the job",
      rule: (sql) => (sql.includes("INSERT INTO transfer_jobs") ? "fail" : undefined),
      dirsCreated: false,
    },
    {
      name: "saving the manifest",
      rule: (sql) => (sql.includes("INSERT INTO transfer_job_files") ? "fail" : undefined),
      dirsCreated: false,
    },
    {
      name: "recording staging",
      rule: (sql, args) => (isFileUpdate(sql) && args[0] === "copying" ? "fail" : undefined),
      dirsCreated: true,
    },
    {
      name: "recording a commit intent",
      rule: (sql, args) => (isFileUpdate(sql) && args[0] === "commitIntent" ? "fail" : undefined),
      dirsCreated: true,
    },
  ];
  for (const { name, rule, dirsCreated } of cases) {
    test(`a failure ${name} stops before anything is written or committed`, async () => {
      const run = startRun({}, rule);
      const id = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
      const snapshot = await settle(run.queue, id);
      expect(snapshot.state).toBe("failed");
      const jobErrors = snapshot.errors.filter((error) => error.relPath === "");
      expect(jobErrors).toHaveLength(1);
      expect(jobErrors[0].message).toContain("The transfer was stopped so nothing is written without a recovery record.");
      expect(run.calls.unrecorded).toEqual([]);
      expect(run.calls.renames).toEqual([]);
      if (name !== "recording a commit intent") expect(run.calls.writes).toEqual([]);
      expect(snapshot.doneFiles).toBe(0);
      expect(await regularFiles()).toEqual([UNRELATED_PART]);
      if (!dirsCreated) expect(await fs.readdir(dest)).toEqual([UNRELATED_PART]);
    });
  }

  test("a failure recording completion stops further commits", async () => {
    const run = startRun({}, (sql, args) => (isFileUpdate(sql) && args[0] === "completed" ? "fail" : undefined));
    const id = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    const snapshot = await settle(run.queue, id);
    expect(snapshot.state).toBe("failed");
    expect(run.calls.unrecorded).toEqual([]);
    // The file whose completion failed is in place, and at most the one other
    // file already past its recorded commit intent; nothing new starts.
    expect(run.calls.renames.length).toBeGreaterThanOrEqual(1);
    expect(run.calls.renames.length).toBeLessThan(FILES.length);
    expect(snapshot.doneFiles).toBe(run.calls.renames.length);
    expect(await regularFiles()).toEqual(
      [UNRELATED_PART, ...run.calls.renames.map((path) => path.slice(dest.length + 1))].sort(),
    );
  });

  test("an unjournaled job is unaffected by a failing journal", async () => {
    const run = startRun({}, () => "fail");
    const id = run.queue.enqueue(request());
    const snapshot = await settle(run.queue, id);
    expect(snapshot.state).toBe("completed");
    await expectCopied(FILES);
  });

  test("progress never writes: each file costs exactly staging, intent and completion", async () => {
    await fs.writeFile(join(src, "a/three.txt"), Buffer.alloc(6 * 1024 * 1024, 7));
    // About a hundred read chunks, each one a progress tick.
    const run = startRun();
    const id = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    const snapshot = await settle(run.queue, id);
    expect(snapshot.state).toBe("completed");
    expect(run.calls.unrecorded).toEqual([]);
    const fileUpdates = run.faults.writes.filter((write) => isFileUpdate(write.sql));
    expect(fileUpdates.map((write) => `${String(write.args.at(-1))} ${String(write.args[0])}`).sort()).toEqual(
      FILES.flatMap((file) => [`${file} commitIntent`, `${file} completed`, `${file} copying`]).sort(),
    );
    // The finished record is removed; nothing is left to recover.
    expect(run.journal.listInterrupted()).toEqual([]);
  });
});

/**
 * Crash at each point, relaunch, review and resume. Each crash point is hit
 * by one target file; the others are wherever the pipeline left them. Every
 * case must finish with each file copied once and counted once, every
 * recorded staging file removed and the unrelated one kept.
 */
describe("crash and restart", () => {
  const cases: {
    name: string;
    points?: Points;
    rule?: () => Faults["rule"];
    recorded: JournalFileState;
    staged: boolean;
    status: "copy" | "retain";
  }[] = [
    { name: "before staging is recorded", rule: () => at("copying"), recorded: "pending", staged: false, status: "copy" },
    { name: "after staging", points: { onStage: inTarget }, recorded: "copying", staged: true, status: "copy" },
    { name: "before the rename", points: { beforeRename: inTarget }, recorded: "commitIntent", staged: true, status: "copy" },
    { name: "after the rename", points: { afterRename: inTarget }, recorded: "commitIntent", staged: true, status: "retain" },
    {
      name: "after completion but before it is recorded",
      rule: () => at("completed"),
      recorded: "commitIntent",
      staged: true,
      status: "retain",
    },
    {
      name: "after completion is recorded",
      rule: afterTargetCompleted,
      recorded: "completed",
      staged: false,
      status: "retain",
    },
  ];

  for (const { name, points, rule, recorded, staged, status } of cases) {
    test(`crash ${name}`, async () => {
      const run = startRun(points, rule?.());
      const jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
      await crashed(run, jobId);
      expect(run.calls.unrecorded).toEqual([]);

      const after = restart();
      const id = onlyJobId(after.journal);
      const states = fileStates(after.db);
      expect(states[TARGET].state).toBe(recorded);
      expect(states[TARGET].staging !== null).toBe(staged);
      if (name === "after staging") expect(existsSync(states[TARGET].staging!)).toBe(true);

      const reviewed = await review(after, id);
      expect(reviewed.files.find((file) => file.relPath === TARGET)?.status).toBe(status);
      expect(reviewed.files.filter((file) => file.status === "decide")).toEqual([]);

      const snapshot = await resume(after, reviewed);
      expect(snapshot.state).toBe("completed");
      expect(snapshot.totalFiles).toBe(FILES.length);
      expect(snapshot.doneFiles).toBe(FILES.length);
      expect(snapshot.doneBytes).toBe(snapshot.totalBytes);
      expect(snapshot.totalBytes).toBe(
        (await Promise.all(FILES.map((file) => fs.stat(join(src, file))))).reduce((sum, st) => sum + st.size, 0),
      );
      await expectCopied(FILES);
      expect(existsSync(join(dest, "a/empty"))).toBe(true);
      expect(await stagingFiles()).toEqual([UNRELATED_PART]);
      expect(after.journal.listInterrupted()).toEqual([]);
      after.db.close();
    });
  }

  test("crash while listing leaves a record that must be scanned again", async () => {
    const run = startRun({}, (sql) => (sql.includes("INSERT INTO transfer_job_files") ? "crash" : undefined));
    const jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    await crashed(run, jobId);
    const after = restart();
    const id = onlyJobId(after.journal);
    const result = await reconcileRecoveredJob(
      after.deps,
      id,
      { from: LOCAL_REF, to: LOCAL_REF },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: false, failure: { code: "manifestIncomplete" } });
    expect(await fs.readdir(dest)).toEqual([UNRELATED_PART]);
    after.db.close();
  });

  test("crash during cancel cleanup: the job stays canceled and never comes back", async () => {
    let jobId = "";
    const run: Run = startRun({
      onStage: (path) => {
        // Cancel as the first staging file appears; cleanup then crashes.
        if (!jobId || !path.includes(".crane-")) return false;
        queueMicrotask(() => run.queue.cancel(jobId));
        return false;
      },
      onRemove: () => true,
    });
    jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    await run.faults.crash;
    run.db.close();
    const after = restart();
    expect(after.journal.listInterrupted()).toEqual([]);
    const state = after.db.prepare("SELECT state FROM transfer_jobs").get() as { state: string };
    expect(state.state).toBe("canceled");
    const id = (after.db.prepare("SELECT id FROM transfer_jobs").get() as { id: string }).id;
    const result = await reconcileRecoveredJob(
      after.deps,
      id,
      { from: LOCAL_REF, to: LOCAL_REF },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: false, failure: { code: "terminal" } });
    after.db.close();
  });

  test("when the cancel record cannot be saved, staging files are kept and the error is shown", async () => {
    let jobId = "";
    let staged = "";
    const run: Run = startRun(
      {
        onStage: (path) => {
          staged = path;
          // fs.createWriteStream opens the file later; under load the cancel can win that race,
          // leaving no file to keep. Create it now so the staging file always exists.
          writeFileSync(path, "");
          queueMicrotask(() => run.queue.cancel(jobId));
          return false;
        },
      },
      (sql, args) => (sql.startsWith("UPDATE transfer_jobs SET state") && args[0] === "canceled" ? "fail" : undefined),
    );
    jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    const snapshot = await settle(run.queue, jobId);
    expect(snapshot.state).toBe("canceled");
    expect(snapshot.errors.some((error) => error.message.includes("Partial files were kept"))).toBe(true);
    expect(existsSync(staged)).toBe(true);
    expect(run.calls.removes).toEqual([]);
    run.db.close();
  });
});

describe("review never overwrites blindly", () => {
  async function crashBeforeAnyStaging(): Promise<{ after: Restarted; id: string }> {
    const run = startRun({}, (_sql, args) => (args[0] === "copying" ? "crash" : undefined));
    const jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    await crashed(run, jobId);
    const after = restart();
    return { after, id: onlyJobId(after.journal) };
  }

  async function crashAfterFirstCompleted(): Promise<{ after: Restarted; id: string }> {
    const run = startRun({}, afterTargetCompleted());
    const jobId = run.queue.enqueue(request(), { journal: { from: LOCAL, to: LOCAL } });
    await crashed(run, jobId);
    const after = restart();
    return { after, id: onlyJobId(after.journal) };
  }

  test("an unfinished file whose destination now exists needs a decision", async () => {
    const { after, id } = await crashBeforeAnyStaging();
    await fs.mkdir(join(dest, "a"), { recursive: true });
    await fs.writeFile(join(dest, TARGET), "a file the user put here");
    const reviewed = await review(after, id);
    const one = reviewed.files.find((file) => file.relPath === TARGET)!;
    expect(one).toMatchObject({ status: "decide", reason: "destinationExists", allowed: ["recopy", "skip"] });
    expect(() => resumeRecoveredJob(after.deps, reviewed, new Map())).toThrow("Choose what to do with a/first/one.txt.");

    const snapshot = await resume(after, reviewed, [[TARGET, "skip"]]);
    expect(snapshot.state).toBe("completed");
    expect(snapshot.totalFiles).toBe(2);
    expect(snapshot.doneFiles).toBe(2);
    expect(await fs.readFile(join(dest, TARGET), "utf8")).toBe("a file the user put here");
    await expectCopied(["a/sub/two.txt", "a/three.txt"]);
    after.db.close();
  });

  test("recopy replaces the destination only when it is still what review saw", async () => {
    const { after, id } = await crashBeforeAnyStaging();
    await fs.mkdir(join(dest, "a"), { recursive: true });
    await fs.writeFile(join(dest, TARGET), "a file the user put here");
    const reviewed = await review(after, id);
    await Bun.sleep(5);
    await fs.writeFile(join(dest, TARGET), "edited again after review!");
    const snapshot = await resume(after, reviewed, [[TARGET, "recopy"]]);
    expect(snapshot.state).toBe("failed");
    expect(snapshot.errors.map((error) => error.message)).toContain(
      "The destination of a/first/one.txt has changed since this transfer was reviewed. Review it again to decide.",
    );
    expect(await fs.readFile(join(dest, TARGET), "utf8")).toBe("edited again after review!");
    expect(snapshot.doneFiles).toBe(2);
    // Still recoverable for another review.
    expect(after.journal.listInterrupted()).toHaveLength(1);
    after.db.close();
  });

  test("a completed file whose destination changed to the same size is not retained", async () => {
    const { after, id } = await crashAfterFirstCompleted();
    const size = (await fs.stat(join(dest, TARGET))).size;
    await fs.writeFile(join(dest, TARGET), "x".repeat(size));
    const reviewed = await review(after, id);
    expect(reviewed.files.find((file) => file.relPath === TARGET)).toMatchObject({
      status: "decide",
      reason: "destinationMismatch",
    });
    const snapshot = await resume(after, reviewed, [[TARGET, "recopy"]]);
    expect(snapshot.state).toBe("completed");
    expect(snapshot.doneFiles).toBe(FILES.length);
    expect(snapshot.doneBytes).toBe(snapshot.totalBytes);
    await expectCopied(FILES);
    after.db.close();
  });

  test("a completed file whose source changed needs a decision", async () => {
    const { after, id } = await crashAfterFirstCompleted();
    await fs.writeFile(join(src, TARGET), "a newer source ".repeat(200));
    const reviewed = await review(after, id);
    expect(reviewed.files.find((file) => file.relPath === TARGET)).toMatchObject({ status: "decide" });
    after.db.close();
  });

  test("a missing source can only be skipped", async () => {
    const { after, id } = await crashBeforeAnyStaging();
    await fs.rm(join(src, "a/three.txt"));
    const reviewed = await review(after, id);
    expect(reviewed.files.find((file) => file.relPath === "a/three.txt")).toMatchObject({
      status: "decide",
      reason: "sourceMissing",
      allowed: ["skip"],
    });
    expect(() => resumeRecoveredJob(after.deps, reviewed, new Map([["a/three.txt", "recopy"]]))).toThrow();
    after.db.close();
  });

  test("a file changed while review reads it is not retained", async () => {
    const { after: first, id } = await crashAfterFirstCompleted();
    first.db.close();
    const touching = new Proxy(local, {
      get(target, key) {
        if (key === "createReadStream") {
          return async (p: string, options?: Parameters<TransferEndpoint["createReadStream"]>[1]) => {
            if (p === join(dest, TARGET)) await fs.utimes(p, new Date(), new Date(Date.now() + 60_000));
            return target.createReadStream(p, options);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const after = restart(touching);
    const reviewed = await review(after, id);
    expect(reviewed.files.find((file) => file.relPath === TARGET)).toMatchObject({
      status: "decide",
      reason: "changedDuringCheck",
    });
    after.db.close();
  });
});

describe("review is read-only and checks the binding and paths", () => {
  async function interrupted(
    journalTo: JournalEndpoint = LOCAL,
    to: EndpointRef = LOCAL_REF,
  ): Promise<{ after: Restarted; id: string }> {
    const run = startRun({}, (_sql, args) => (args[0] === "commitIntent" ? "crash" : undefined));
    const jobId = run.queue.enqueue({ ...request(), to }, { journal: { from: LOCAL, to: journalTo } });
    await crashed(run, jobId);
    const after = restart();
    return { after, id: onlyJobId(after.journal) };
  }

  test("review changes neither the database nor the destination", async () => {
    const { after, id } = await interrupted();
    const dump = (): unknown => [
      after.db.prepare("SELECT * FROM transfer_jobs").all(),
      after.db.prepare("SELECT * FROM transfer_job_files ORDER BY rel_path").all(),
    ];
    const listing = async (): Promise<string[]> => [...(await stagingFiles()), ...(await fs.readdir(dest))];
    const beforeDb = dump();
    const beforeFiles = await listing();
    const faults = new Faults();
    faults.rule = () => "fail";
    const readOnly = new TransferJournal(faultyDb(after.db, faults), directory);
    const result = await reconcileRecoveredJob(
      { ...after.deps, journal: readOnly },
      id,
      { from: LOCAL_REF, to: LOCAL_REF },
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(dump()).toEqual(beforeDb);
    expect(await listing()).toEqual(beforeFiles);
    after.db.close();
  });

  test("a destination root that is gone is unavailable and never recreated", async () => {
    const { after, id } = await interrupted();
    rmSync(dest, { recursive: true, force: true });
    const result = await reconcileRecoveredJob(
      after.deps,
      id,
      { from: LOCAL_REF, to: LOCAL_REF },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: false, failure: { code: "rootUnavailable", side: "destination" } });
    expect(existsSync(dest)).toBe(false);
    after.db.close();
  });

  test("a recorded folder replaced by a link stops review", async () => {
    const { after, id } = await interrupted();
    const elsewhere = join(dir, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.rm(join(dest, "a/sub"), { recursive: true, force: true });
    await fs.symlink(elsewhere, join(dest, "a/sub"), "junction");
    const result = await reconcileRecoveredJob(
      after.deps,
      id,
      { from: LOCAL_REF, to: LOCAL_REF },
      new AbortController().signal,
    );
    expect(result).toEqual({ ok: false, failure: { code: "pathChanged", side: "destination", relPath: "a/sub" } });
    after.db.close();
  });

  test("a remote side binds only to a connected session on the recorded server", async () => {
    const fav: Favorite = {
      id: crypto.randomUUID(),
      name: "Server",
      protocol: "sftp",
      host: "files.example.test",
      port: 22,
      username: "crane",
      authMethod: "password",
      secretStored: true,
      colorLabel: "none",
      sortOrder: 0,
      createdAt: 1,
    };
    favorites = [fav];
    const remote: JournalEndpoint = {
      kind: "favorite",
      favoriteId: fav.id,
      protocol: "sftp",
      host: fav.host,
      port: 22,
      username: "crane",
      security: { kind: "sshHostKey" },
    };
    profiles.set("old-session", {
      protocol: "sftp",
      host: fav.host,
      port: 22,
      username: "crane",
      auth: { method: "password", password: "pw" },
    });
    const { after, id } = await interrupted(remote, { kind: "sftp", sessionId: "old-session" });
    profiles.clear();
    const signal = new AbortController().signal;
    // The stale session id from the earlier run means nothing now.
    expect(
      await reconcileRecoveredJob(after.deps, id, { from: LOCAL_REF, to: { kind: "sftp", sessionId: "old-session" } }, signal),
    ).toEqual({
      ok: false,
      failure: { code: "rebind", side: "destination", problem: "notConnected" },
    });
    profiles.set("other", {
      protocol: "sftp",
      host: "other.example.test",
      port: 22,
      username: "crane",
      auth: { method: "password", password: "pw" },
    });
    expect(
      await reconcileRecoveredJob(after.deps, id, { from: LOCAL_REF, to: { kind: "sftp", sessionId: "other" } }, signal),
    ).toEqual({
      ok: false,
      failure: { code: "rebind", side: "destination", problem: "wrongServer" },
    });
    profiles.set("new-session", {
      protocol: "sftp",
      host: fav.host,
      port: 22,
      username: "crane",
      auth: { method: "password", password: "pw" },
    });
    const reviewed = await review(after, id, { from: LOCAL_REF, to: { kind: "sftp", sessionId: "new-session" } });
    const snapshot = await resume(
      { ...after, queue: after.queue, deps: { ...after.deps, sessions: recoverySessions } },
      reviewed,
    );
    expect(snapshot.state).toBe("completed");
    await expectCopied(FILES);
    after.db.close();
  });

  test("a review can resume the job only once", async () => {
    const { after, id } = await interrupted();
    const reviewed = await review(after, id);
    const first = resumeRecoveredJob(after.deps, reviewed, new Map());
    const second = resumeRecoveredJob(after.deps, reviewed, new Map());
    const [a, b] = [await settle(after.queue, first), await settle(after.queue, second)];
    expect(a.state).toBe("completed");
    expect(b.state).toBe("failed");
    expect(a.doneFiles).toBe(FILES.length);
    expect(b.doneFiles).toBe(0);
    await expectCopied(FILES);
    // A second review of the finished job finds nothing to resume.
    expect(() => resumeRecoveredJob(after.deps, reviewed, new Map())).toThrow();
    after.db.close();
  });
});

describe("journal recovery primitives", () => {
  function seeded(): { journal: TransferJournal; db: Database.Database; id: string } {
    const db = openDb();
    const journal = new TransferJournal(db, directory);
    const id = journal.createJob({
      from: LOCAL,
      to: LOCAL,
      sourceBase: src,
      destDir: dest,
      names: ["a"],
      options: { verification: "metadata" },
    });
    journal.recordManifest(id, [
      { relPath: TARGET, kind: "file", size: 1 },
      { relPath: "a/two.txt", kind: "file", size: 1 },
    ]);
    return { journal, db, id };
  }

  test("updateFiles changes all entries or none", () => {
    const { journal, db, id } = seeded();
    expect(() =>
      journal.updateFiles(id, [
        { relPath: TARGET, update: { state: "completed" } },
        { relPath: "a/missing.txt", update: { state: "completed" } },
      ]),
    ).toThrow(TransferJournalError);
    expect(fileStates(db)[TARGET].state).toBe("pending");
    db.close();
  });

  test("clearStaging forgets only the exact recorded path, and ownsStaging checks it", () => {
    const { journal, db, id } = seeded();
    const staging = join(dest, "a", UNRELATED_PART);
    journal.updateFile(id, TARGET, { state: "copying", stagingPath: staging });
    expect(journal.ownsStaging(id, TARGET, staging)).toBe(true);
    expect(journal.ownsStaging(id, "a/two.txt", staging)).toBe(false);
    journal.clearStaging(id, [{ relPath: TARGET, stagingPath: `${staging}.other` }]);
    expect(fileStates(db)[TARGET].staging).toBe(staging);
    journal.clearStaging(id, [{ relPath: TARGET, stagingPath: staging }]);
    expect(fileStates(db)[TARGET].staging).toBeNull();
    db.close();
  });

  test("beginRecovery claims a reviewed record once", () => {
    const { journal, db, id } = seeded();
    const loaded = journal.loadForExecution(id);
    if (!loaded.ok) throw new Error("not loadable");
    expect(() => journal.beginRecovery(id, loaded.job.updatedAt - 1)).toThrow("changed since it was reviewed");
    journal.beginRecovery(id, loaded.job.updatedAt);
    expect(() => journal.beginRecovery(id, loaded.job.updatedAt)).toThrow("changed since it was reviewed");
    journal.setJobState(id, "canceled");
    expect(() => journal.beginRecovery(id, loaded.job.updatedAt)).toThrow("can no longer be resumed");
    db.close();
  });

  test("discarding a canceled job that still owns staging keeps it for cleanup", () => {
    const { journal, db, id } = seeded();
    journal.updateFile(id, TARGET, { state: "canceled", stagingPath: join(dest, "a", UNRELATED_PART) });
    journal.setJobState(id, "canceled");
    expect(journal.discard(id)).toEqual({ removed: false });
    expect(journal.listInterrupted().map((job) => (job.status === "unreadable" ? job.status : job.state))).toEqual([
      "cleanupPending",
    ]);
    db.close();
  });
});
