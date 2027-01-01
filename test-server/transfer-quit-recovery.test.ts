import type { EndpointRef, TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import { type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, promises as fs, mkdtempSync, rmSync } from "node:fs";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { JournalEndpoint } from "../src/shared/transfer/transfer-recovery.types";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferJournal } from "../src/main/services/transfer/transfer-journal";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { TransferRecoveryService } from "../src/main/services/transfer/transfer-recovery-service";
import { initializeDatabase } from "../src/main/services/database-schema";
import { join } from "node:path";
import { openTestDatabase } from "./test-database";
import { tmpdir } from "node:os";

/**
 * Quit suspends what can be recovered and cancels the rest; the next launch
 * lists it without connecting, and review or discard explain every way
 * reconnecting can fail. The destination is a saved favorite in the record;
 * the bytes go to a local folder so no server is needed.
 */

const TERMINAL = ["completed", "failed", "canceled"];
const LOCAL: JournalEndpoint = { kind: "local" };
const LOCAL_REF: EndpointRef = { kind: "local" };
const FILES = ["a/one.txt", "a/two.txt", "a/three.txt"];
const UNRELATED_PART = ".crane-00000000-0000-4000-8000-000000000000.crane-part";
const never = <T>(): Promise<T> => new Promise<T>(() => {});

const queueSessions = { status: () => "connected", transferConcurrency: () => 1 } as unknown as SessionManager;
const local = makeEndpoint(queueSessions, LOCAL_REF);

const FAVORITE: Favorite = {
  id: "fav-1",
  name: "Files",
  protocol: "sftp",
  host: "files.example.test",
  port: 22,
  username: "crane",
  authMethod: "password",
  secretStored: false,
  colorLabel: "none",
  sortOrder: 0,
  createdAt: 1,
};
const REMOTE: JournalEndpoint = {
  kind: "favorite",
  favoriteId: FAVORITE.id,
  protocol: "sftp",
  host: FAVORITE.host,
  port: 22,
  username: "crane",
  security: { kind: "sshHostKey" },
};
const PROFILE: ConnectProfile = {
  protocol: "sftp",
  host: FAVORITE.host,
  port: 22,
  username: "crane",
  auth: { method: "password", password: "one-time" },
};

let dir: string;
let dbFile: string;
let src: string;
let dest: string;
let favorites: Favorite[];
const directory = { listFavorites: () => favorites.map((favorite) => ({ ...favorite })) };

/** Hooks into the local endpoint: hold a staging write open, or make removes hang. */
interface Gates {
  reading?: () => void;
  readGate?: Promise<void>;
  removeHangs?: boolean;
}

function gated(gates: Gates): TransferEndpoint {
  return {
    ...local,
    supportsRanges: local.supportsRanges,
    statOrNull: (p) => local.statOrNull(p),
    listEntries: (d) => local.listEntries(d),
    mkdirp: (p) => local.mkdirp(p),
    createReadStream: (p, options) => local.createReadStream(p, options),
    // Held once the staging file exists and is recorded, as a copy in flight is.
    createWriteStream: async (p, mode, options) => {
      const stream = await local.createWriteStream(p, mode, options);
      // Wait for the file to open so it exists on disk before the hold.
      const opening = stream as unknown as { pending?: boolean; once(event: "ready", fn: () => void): void };
      if (opening.pending) await new Promise<void>((resolve) => opening.once("ready", resolve));
      if (gates.readGate) {
        gates.reading?.();
        await gates.readGate;
      }
      return stream;
    },
    setMeta: (p, meta) => local.setMeta(p, meta),
    renameReplacing: (from, to, options) => local.renameReplacing(from, to, options),
    removeFile: (p) => (gates.removeHangs ? never() : local.removeFile(p)),
    dispose: () => {},
  };
}

function openDb(): Database.Database {
  const db = openTestDatabase(dbFile);
  initializeDatabase(db);
  return db;
}

interface Run {
  db: Database.Database;
  journal: TransferJournal;
  queue: TransferQueue;
  updates: TransferJobSnapshot[];
}

function startRun(gates: Gates = {}): Run {
  const db = openDb();
  const journal = new TransferJournal(db, directory);
  const updates: TransferJobSnapshot[] = [];
  const endpoint = gated(gates);
  const queue: TransferQueue = new TransferQueue(
    queueSessions,
    { onUpdate: (snapshot) => updates.push(snapshot), onConflict: () => {} },
    1,
    () => endpoint,
    () => ({ stallTimeoutMs: 30_000 }),
    undefined,
    journal,
  );
  return { db, journal, queue, updates };
}

function request(): TransferRequest {
  return { from: LOCAL_REF, to: LOCAL_REF, sourceBase: src, destDir: dest, names: ["a"] };
}

function jobState(db: Database.Database): string | undefined {
  return (db.prepare("SELECT state FROM transfer_jobs").get() as { state: string } | undefined)?.state;
}

function recordedStaging(db: Database.Database): string[] {
  return (
    db.prepare("SELECT staging_path FROM transfer_job_files WHERE staging_path IS NOT NULL").all() as {
      staging_path: string;
    }[]
  ).map((row) => row.staging_path);
}

async function partFiles(): Promise<string[]> {
  const found: string[] = [];
  const walk = async (path: string, rel: string): Promise<void> => {
    for (const entry of await fs.readdir(path, { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(path, entry.name), child);
      else if (entry.name.endsWith(".crane-part")) found.push(child);
    }
  };
  await walk(dest, "");
  return found.sort();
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

/**
 * Start a journaled job and hold it at its first staging write, with its
 * file list saved and a staging file recorded. Returns the gate that lets the read go on.
 */
async function heldJob(
  gates: Gates = {},
  endpoints = { from: LOCAL, to: LOCAL },
): Promise<{ run: Run; id: string; release: () => void }> {
  let release!: () => void;
  let reading!: () => void;
  const readStarted = new Promise<void>((resolve) => (reading = resolve));
  gates.readGate = new Promise<void>((resolve) => (release = resolve));
  gates.reading = reading;
  const run = startRun(gates);
  const id = run.queue.enqueue(request(), { journal: endpoints });
  await readStarted;
  return { run, id, release };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "crane-quit-recovery-"));
  dbFile = join(dir, "crane.db");
  src = join(dir, "src");
  dest = join(dir, "dest");
  favorites = [FAVORITE];
  await fs.mkdir(join(src, "a"), { recursive: true });
  await fs.mkdir(dest);
  for (const [index, file] of FILES.entries()) await fs.writeFile(join(src, file), `file ${index} `.repeat(500));
  await fs.writeFile(join(dest, UNRELATED_PART), "someone else's partial file");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("quit", () => {
  test("suspends an eligible job: streams stop, the record is saved, then partial files go", async () => {
    const { run, id, release } = await heldJob();
    expect(run.queue.suspendableCount()).toBe(1);
    const quitting = run.queue.suspend();
    release();
    const result = await quitting;
    expect(result).toEqual({ timedOut: false, remaining: 0, suspended: 1 });

    const snapshot = run.queue.snapshots().find((job) => job.id === id)!;
    expect(snapshot.suspended).toBe(true);
    expect(snapshot.recovery).toEqual({ kept: true });
    expect(jobState(run.db)).toBe("suspended");
    expect(await partFiles()).toEqual([UNRELATED_PART]);
    expect(recordedStaging(run.db)).toEqual([]);
    const listed = run.journal.listInterrupted();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "reviewable", state: "suspended" });
    run.db.close();
  });

  test("a job canceled before quitting stays canceled", async () => {
    const { run, id, release } = await heldJob();
    run.queue.cancel(id);
    release();
    await settle(run.queue, id);
    expect(run.queue.suspendableCount()).toBe(0);
    expect(await run.queue.suspend()).toEqual({ timedOut: false, remaining: 0, suspended: 0 });
    expect(run.queue.snapshots().find((job) => job.id === id)?.suspended).toBeUndefined();
    expect(run.journal.listInterrupted()).toEqual([]);
    expect(await partFiles()).toEqual([UNRELATED_PART]);
    run.db.close();
  });

  test("a job that can't be recovered is canceled and cleaned up as before", async () => {
    let release!: () => void;
    let reading!: () => void;
    const readStarted = new Promise<void>((resolve) => (reading = resolve));
    const run = startRun({ readGate: new Promise<void>((resolve) => (release = resolve)), reading });
    const id = run.queue.enqueue(request(), { notRecoverable: { code: "unsavedSession" } });
    await readStarted;
    expect(run.queue.snapshots().find((job) => job.id === id)?.recovery).toEqual({
      kept: false,
      reason: { code: "unsavedSession" },
    });
    expect(run.queue.suspendableCount()).toBe(0);
    const quitting = run.queue.suspend();
    release();
    expect(await quitting).toEqual({ timedOut: false, remaining: 0, suspended: 0 });
    const snapshot = run.queue.snapshots().find((job) => job.id === id)!;
    expect(snapshot.state).toBe("canceled");
    expect(snapshot.suspended).toBeUndefined();
    expect(jobState(run.db)).toBeUndefined();
    expect(await partFiles()).toEqual([UNRELATED_PART]);
    run.db.close();
  });

  test("repeated quit requests are harmless", async () => {
    const { run, id, release } = await heldJob();
    const first = run.queue.suspend();
    const second = run.queue.suspend();
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a.suspended + b.suspended).toBe(1);
    expect(await run.queue.suspend()).toEqual({ timedOut: false, remaining: 0, suspended: 0 });
    expect(await run.queue.shutdown()).toEqual({ timedOut: false, remaining: 0 });
    expect(run.queue.snapshots().find((job) => job.id === id)?.suspended).toBe(true);
    expect(jobState(run.db)).toBe("suspended");
    expect(run.journal.listInterrupted()).toHaveLength(1);
    run.db.close();
  });

  test("a cleanup that times out still leaves the job saved, with its partial files recorded", async () => {
    const { run, release } = await heldJob({ removeHangs: true });
    const quitting = run.queue.suspend(100);
    release();
    const result = await quitting;
    expect(result.timedOut).toBe(true);
    expect(result.suspended).toBe(1);
    // Saved as suspended before any remove started; the hung remove never cleared its path.
    expect(jobState(run.db)).toBe("suspended");
    expect(recordedStaging(run.db).length).toBeGreaterThan(0);
    run.db.close();
  });

  test("closing the window still cancels: shutdown never keeps a job", async () => {
    const { run, id, release } = await heldJob();
    const closing = run.queue.shutdown();
    release();
    await closing;
    const snapshot = run.queue.snapshots().find((job) => job.id === id)!;
    expect(snapshot.state).toBe("canceled");
    expect(snapshot.suspended).toBeUndefined();
    expect(jobState(run.db)).not.toBe("suspended");
    expect(run.journal.listInterrupted()).toEqual([]);
    expect(await partFiles()).toEqual([UNRELATED_PART]);
    run.db.close();
  });
});

/** A relaunched process: a new database connection and recovery service with fake connections. */
function relaunch(options: {
  connect?: (favoriteId: string, secret: string | undefined) => Promise<string> | string;
  endpoint?: TransferEndpoint;
  cleanupTimeoutMs?: number;
}): {
  db: Database.Database;
  journal: TransferJournal;
  service: TransferRecoveryService;
  queue: TransferQueue;
  connects: { favoriteId: string; secret: string | undefined }[];
  disconnects: string[];
} {
  const db = openDb();
  const journal = new TransferJournal(db, directory);
  const endpoint = options.endpoint ?? local;
  const queue: TransferQueue = new TransferQueue(
    queueSessions,
    { onUpdate: () => {}, onConflict: () => {} },
    1,
    () => endpoint,
    () => ({}),
    undefined,
    journal,
  );
  const profiles = new Map<string, ConnectProfile>();
  const connects: { favoriteId: string; secret: string | undefined }[] = [];
  const disconnects: string[] = [];
  const service = new TransferRecoveryService({
    journal,
    favorites: directory,
    sessions: {
      status: (id) => (profiles.has(id) ? "connected" : "disconnected"),
      profileOf: (id) => {
        const profile = profiles.get(id);
        if (!profile) throw new Error("Session not found");
        return structuredClone(profile);
      },
      disconnect: (id) => {
        disconnects.push(id);
        profiles.delete(id);
      },
    },
    connect: async (favoriteId, secret) => {
      connects.push({ favoriteId, secret });
      const id = await (options.connect ?? (() => "session-1"))(favoriteId, secret);
      profiles.set(id, PROFILE);
      return id;
    },
    openEndpoint: () => endpoint,
    queue,
    cleanupTimeoutMs: options.cleanupTimeoutMs,
  });
  return { db, journal, service, queue, connects, disconnects };
}

/** Quit with one job whose destination is the saved favorite. */
async function quitWithRemoteJob(gates: Gates = {}, timeoutMs?: number): Promise<string> {
  const { run, release } = await heldJob(gates, { from: LOCAL, to: REMOTE });
  const quitting = run.queue.suspend(timeoutMs);
  release();
  await quitting;
  const id = run.journal.listInterrupted()[0].id;
  run.db.close();
  return id;
}

function errorWith(message: string, code?: string): Error {
  return Object.assign(new Error(message), code ? { code } : {});
}

describe("after relaunch", () => {
  test("listing interrupted transfers never connects", async () => {
    await quitWithRemoteJob();
    const after = relaunch({});
    const listed = after.journal.listInterrupted();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: "reviewable", to: REMOTE });
    expect(after.connects).toEqual([]);
    after.db.close();
  });

  test("a favorite with no saved password asks for a one-time one, then resumes", async () => {
    const id = await quitWithRemoteJob();
    const after = relaunch({
      connect: (_favoriteId, secret) => {
        if (secret === undefined) throw errorWith("No saved password", "ENOSECRET");
        if (secret !== "right") throw errorWith("All configured authentication methods failed");
        return "session-1";
      },
    });
    expect(await after.service.review(id)).toEqual({
      ok: false,
      problem: {
        code: "needsSecret",
        side: "destination",
        kind: "password",
        host: FAVORITE.host,
        username: "crane",
        rejected: false,
      },
    });
    const wrong = await after.service.review(id, { destination: "wrong" });
    expect(wrong).toMatchObject({ ok: false, problem: { code: "needsSecret", rejected: true } });

    const reviewed = await after.service.review(id, { destination: "right" });
    if (!reviewed.ok) throw new Error(JSON.stringify(reviewed.problem));
    expect(reviewed.review.totals.copyFiles + reviewed.review.totals.retainFiles).toBe(FILES.length);
    // Nothing was written by the review.
    expect(existsSync(join(dest, "a/one.txt"))).toBe(false);

    const resumed = after.service.resume(id, {});
    if (!resumed.ok) throw new Error(resumed.message);
    const snapshot = await settle(after.queue, resumed.queueJobId);
    expect(snapshot.state).toBe("completed");
    for (const file of FILES) {
      expect(await fs.readFile(join(dest, file), "utf8")).toBe(await fs.readFile(join(src, file), "utf8"));
    }
    after.service.jobSettled(resumed.queueJobId);
    expect(after.disconnects).toContain("session-1");
    expect(after.journal.listInterrupted()).toEqual([]);
    after.db.close();
  });

  test("a host-key mismatch stops the review without changing anything", async () => {
    const id = await quitWithRemoteJob();
    const after = relaunch({
      connect: () => {
        throw errorWith("Host denied (verification failed)");
      },
    });
    const result = await after.service.review(id);
    expect(result).toMatchObject({
      ok: false,
      problem: { code: "connectFailed", side: "destination", reason: "hostKeyRejected" },
    });
    if (!result.ok && result.problem.code === "connectFailed")
      expect(result.problem.message).toContain("host key wasn't trusted");
    expect(after.journal.listInterrupted()[0]).toMatchObject({ state: "suspended" });
    after.db.close();
  });

  test("an offline server is reported as unreachable", async () => {
    const id = await quitWithRemoteJob();
    const after = relaunch({
      connect: () => {
        throw errorWith("connect ECONNREFUSED 10.0.0.1:22", "ECONNREFUSED");
      },
    });
    const result = await after.service.review(id);
    expect(result).toMatchObject({ ok: false, problem: { code: "connectFailed", reason: "offline" } });
    if (!result.ok && result.problem.code === "connectFailed") expect(result.problem.message).toContain("couldn't reach");
    after.db.close();
  });

  test("discard while offline keeps a cleanup-pending record to retry or forget", async () => {
    const id = await quitWithRemoteJob({ removeHangs: true }, 100);
    const after = relaunch({
      connect: () => {
        throw errorWith("connect ETIMEDOUT", "ETIMEDOUT");
      },
    });
    const result = await after.service.discard(id);
    expect(result).toMatchObject({ status: "cleanupPending", problem: { code: "connectFailed", reason: "offline" } });
    expect(after.journal.listInterrupted()[0]).toMatchObject({ state: "cleanupPending" });
    after.service.forget(id);
    expect(after.journal.listInterrupted()).toEqual([]);
    // Forget leaves the partial files where they are.
    expect((await partFiles()).length).toBeGreaterThan(1);
    after.db.close();
  });

  test("a cleanup timeout keeps the record; a retry removes only the recorded partial files", async () => {
    const id = await quitWithRemoteJob({ removeHangs: true }, 100);
    const leftover = await partFiles();
    expect(leftover.length).toBeGreaterThan(1);

    const hung = relaunch({ endpoint: gated({ removeHangs: true }), cleanupTimeoutMs: 50 });
    expect(await hung.service.discard(id)).toMatchObject({ status: "cleanupPending", problem: { code: "timedOut" } });
    expect(hung.journal.listInterrupted()[0]).toMatchObject({ state: "cleanupPending" });
    expect(hung.disconnects).toContain("session-1");
    hung.db.close();

    const after = relaunch({});
    expect(await after.service.cleanup(id)).toEqual({ status: "removed" });
    expect(await partFiles()).toEqual([UNRELATED_PART]);
    expect(after.journal.listInterrupted()).toEqual([]);
    after.db.close();
  });
});
