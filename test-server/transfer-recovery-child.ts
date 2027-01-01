import type { ConnectProfile, SessionStatusEvent } from "../src/shared/sftp/sftp.types";
import type { EndpointRef, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { TransferRateLimiter, createThrottle } from "../src/main/services/transfer/transfer-rate-limiter";
import type Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { RecoverySessions } from "../src/main/services/transfer/transfer-recovery-endpoint";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferJournal } from "../src/main/services/transfer/transfer-journal";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { TransferRecoveryService } from "../src/main/services/transfer/transfer-recovery-service";
import { assessRecoverability } from "../src/main/services/transfer/transfer-recovery-endpoint";
import { createInterface } from "node:readline";
import { initializeDatabase } from "../src/main/services/database-schema";
import { openTestDatabase } from "./test-database";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * One Crane process for transfer-recovery.test.ts, run with `bun`. Not a
 * test file itself: the parent test spawns it, so a quit or a forced kill
 * ends a real process and the next run starts from the database alone.
 *
 *   bun test-server/transfer-recovery-child.ts run <config.json>
 *     Queue one journaled copy, throttled so it is still in flight. Print
 *     `READY <json>` once the first items are done and `holdFile` has bytes
 *     in flight, then wait. A `quit` line on stdin suspends the queue the way
 *     ⌘Q does and exits 0. The parent may instead SIGKILL this process.
 *
 *   bun test-server/transfer-recovery-child.ts recover <config.json>
 *     A fresh launch: list the interrupted job, review it over new
 *     connections, resume it, and print `DONE <json>` once it settles.
 *
 * With `fake` sides every endpoint is the local disk and connections are
 * simulated, so the offline run needs no server. Without it the sides
 * connect for real through SessionManager, at one transfer channel each.
 */

export type ChildSide = { kind: "local" } | { kind: "favorite"; favorite: Favorite; profile: ConnectProfile; fake?: boolean };

export interface ChildConfig {
  dbFile: string;
  from: ChildSide;
  to: ChildSide;
  sourceBase: string;
  destDir: string;
  names: string[];
  /** Throttle for the first run, in bytes per second. */
  rateBytesPerSec: number;
  /** The relative path that must be in flight when READY is printed. */
  holdFile: string;
  /** Files that must be done first. */
  minDoneFiles: number;
  /** Bytes of the job that must be done first, so holdFile has started writing. */
  minDoneBytes: number;
}

export interface ReadyMessage {
  jobId: string;
  sessions: string[];
  pid: number;
}

export interface QuitMessage {
  timedOut: boolean;
  remaining: number;
  suspended: number;
}

export interface DoneMessage {
  interrupted: number;
  sessions: string[];
  disconnected: string[];
  review: { retainFiles: number; copyFiles: number; decideFiles: number; staleStagingFiles: number };
  state: string;
  doneFiles: number;
  errors: string[];
  interruptedAfter: number;
}

const [mode, configPath] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath, "utf8")) as ChildConfig;
const sides = [config.from, config.to].filter((side) => side.kind === "favorite");
const live = sides.some((side) => !side.fake);
const favorites = [...new Map(sides.map((side) => [side.favorite.id, side.favorite])).values()];
const directory = { listFavorites: () => favorites.map((favorite) => ({ ...favorite })) };

function emit(tag: string, body: unknown): void {
  process.stdout.write(`${tag} ${JSON.stringify(body)}\n`);
}

function openDb(): Database.Database {
  const db = openTestDatabase(config.dbFile);
  initializeDatabase(db);
  return db;
}

/** Connections for this process: real ones, or a map of simulated sessions on the local disk. */
interface Connections {
  manager: SessionManager;
  sessions: RecoverySessions & { disconnect(id: string): void };
  connect(profile: ConnectProfile): Promise<string>;
  endpoint(ref: EndpointRef): TransferEndpoint;
  opened: string[];
  disconnected: string[];
  close(): void;
}

/**
 * The queue paces only bytes that cross a connection, so a local-to-local
 * copy would finish before the parent could stop it. Pace its reads here.
 */
function pacedLocal(local: TransferEndpoint, limiter: TransferRateLimiter | undefined): TransferEndpoint {
  if (!limiter || sides.length > 0) return local;
  const read = local.createReadStream.bind(local);
  local.createReadStream = async (p, options) => {
    const stream = await read(p, options);
    const throttle = createThrottle({
      limiter,
      weight: 1,
      signal: new AbortController().signal,
      onWait: () => {},
      onResume: () => {},
    });
    stream.on("error", (err) => throttle.destroy(err));
    throttle.on("close", () => stream.destroy());
    return stream.pipe(throttle);
  };
  return local;
}

function connections(onStatus: (event: SessionStatusEvent) => void, limiter?: TransferRateLimiter): Connections {
  const opened: string[] = [];
  const disconnected: string[] = [];
  if (live) {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus });
    // Session ids are a per-process counter (s1, s2, ...), so a relaunch hands
    // out the same ids again. Start the first run's counter elsewhere, so a
    // recovery that leaned on a recorded session id would fail here.
    if (mode === "run") (manager as unknown as { seq: number }).seq = 1000;
    return {
      manager,
      sessions: {
        status: (id) => manager.status(id),
        profileOf: (id) => manager.profileOf(id),
        disconnect: (id) => {
          disconnected.push(id);
          manager.disconnect(id);
        },
      },
      connect: async (profile) => {
        const { sessionId } = await manager.connect(profile);
        opened.push(sessionId);
        return sessionId;
      },
      endpoint: (ref) => (ref.kind === "local" ? pacedLocal(makeEndpoint(manager, ref), limiter) : makeEndpoint(manager, ref)),
      opened,
      disconnected,
      close: () => manager.disconnectAll(),
    };
  }
  const profiles = new Map<string, ConnectProfile>();
  const manager = {
    status: (id: string) => (profiles.has(id) ? "connected" : "disconnected"),
    transferConcurrency: () => 1,
    profileOf: (id: string) => {
      const profile = profiles.get(id);
      if (!profile) throw new Error("Session not found");
      return structuredClone(profile);
    },
  } as unknown as SessionManager;
  const local = pacedLocal(makeEndpoint(manager, { kind: "local" }), limiter);
  return {
    manager,
    sessions: {
      status: (id) => (profiles.has(id) ? "connected" : "disconnected"),
      profileOf: (id) => manager.profileOf(id),
      disconnect: (id) => {
        disconnected.push(id);
        profiles.delete(id);
      },
    },
    connect: async (profile) => {
      // A new process never reuses an id from an earlier one.
      const id = `session-${randomUUID()}`;
      profiles.set(id, profile);
      opened.push(id);
      return id;
    },
    endpoint: () => local,
    opened,
    disconnected,
    close: () => profiles.clear(),
  };
}

function makeQueue(
  conn: Connections,
  journal: TransferJournal,
  limiter: TransferRateLimiter,
  onUpdate: (snapshot: TransferJobSnapshot) => void,
): TransferQueue {
  return new TransferQueue(
    conn.manager,
    { onUpdate, onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "skip", true) },
    1,
    (_manager, ref) => conn.endpoint(ref),
    () => ({ stallTimeoutMs: 60_000 }),
    limiter,
    journal,
  );
}

let queue: TransferQueue;

async function run(): Promise<void> {
  const db = openDb();
  const journal = new TransferJournal(db, directory);
  const limiter = new TransferRateLimiter();
  limiter.setRate(config.rateBytesPerSec);
  let ready: ((snapshot: TransferJobSnapshot) => void) | null = null;
  const reached = new Promise<TransferJobSnapshot>((resolve) => (ready = resolve));
  const conn = connections((event) => queue.handleSessionStatus(event), limiter);
  queue = makeQueue(conn, journal, limiter, (snapshot) => {
    if (TERMINAL.includes(snapshot.state) && !snapshot.suspended) {
      emit("FAILED", { state: snapshot.state, errors: snapshot.errors.map((error) => error.message) });
      process.exit(3);
    }
    if (
      snapshot.doneFiles >= config.minDoneFiles &&
      snapshot.doneBytes >= config.minDoneBytes &&
      snapshot.currentFiles.includes(config.holdFile)
    )
      ready?.(snapshot);
  });

  // One session per favorite; the same favorite on both sides shares it.
  const bySide = new Map<string, string>();
  const refFor = async (side: ChildSide): Promise<EndpointRef> => {
    if (side.kind === "local") return { kind: "local" };
    let id = bySide.get(side.favorite.id);
    if (!id) {
      id = await conn.connect(side.profile);
      bySide.set(side.favorite.id, id);
    }
    return { kind: "sftp", sessionId: id };
  };
  const from = await refFor(config.from);
  const to = await refFor(config.to);
  const assessed = assessRecoverability({ operation: "copy", origin: "selection", from, to }, conn.sessions, directory);
  if (!assessed.recoverable) throw new Error(`Not recoverable: ${JSON.stringify(assessed.reason)}`);
  const jobId = queue.enqueue(
    { from, to, sourceBase: config.sourceBase, destDir: config.destDir, names: config.names },
    { journal: { from: assessed.from, to: assessed.to } },
  );
  await reached;
  ready = null;
  emit("READY", { jobId, sessions: conn.opened, pid: process.pid } satisfies ReadyMessage);

  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() !== "quit") continue;
    const result = await queue.suspend();
    db.close();
    conn.close();
    emit("QUIT", result satisfies QuitMessage);
    process.exit(0);
  }
}

const TERMINAL = ["completed", "failed", "canceled"];

async function settle(id: string, timeoutMs: number): Promise<TransferJobSnapshot> {
  const started = Date.now();
  for (;;) {
    const snapshot = queue.snapshots().find((job) => job.id === id);
    if (snapshot && TERMINAL.includes(snapshot.state) && queue.activeCount() === 0) return snapshot;
    if (Date.now() - started > timeoutMs) throw new Error(`Job ${id} did not settle (${snapshot?.state})`);
    await Bun.sleep(20);
  }
}

async function recover(): Promise<void> {
  const db = openDb();
  const journal = new TransferJournal(db, directory);
  const conn = connections((event) => queue.handleSessionStatus(event));
  queue = makeQueue(conn, journal, new TransferRateLimiter(), () => {});
  const interrupted = journal.listInterrupted();
  if (interrupted.length !== 1 || interrupted[0].status !== "reviewable")
    throw new Error(`Expected one reviewable job: ${JSON.stringify(interrupted)}`);
  const profiles = new Map(sides.map((side) => [side.favorite.id, side.profile]));
  const service = new TransferRecoveryService({
    journal,
    favorites: directory,
    sessions: conn.sessions,
    connect: (favoriteId) => conn.connect(profiles.get(favoriteId)!),
    openEndpoint: (ref) => conn.endpoint(ref),
    queue,
  });
  const reviewed = await service.review(interrupted[0].id);
  if (!reviewed.ok) throw new Error(`Review failed: ${JSON.stringify(reviewed.problem)}`);
  const resumed = service.resume(interrupted[0].id, {});
  if (!resumed.ok) throw new Error(`Resume failed: ${resumed.message}`);
  const snapshot = await settle(resumed.queueJobId, 120_000);
  service.jobSettled(resumed.queueJobId);
  const { totals, staleStagingFiles } = reviewed.review;
  const done: DoneMessage = {
    interrupted: interrupted.length,
    sessions: conn.opened,
    disconnected: conn.disconnected,
    review: {
      retainFiles: totals.retainFiles,
      copyFiles: totals.copyFiles,
      decideFiles: totals.decideFiles,
      staleStagingFiles,
    },
    state: snapshot.state,
    doneFiles: snapshot.doneFiles,
    errors: snapshot.errors.map((error) => error.message),
    interruptedAfter: journal.listInterrupted().length,
  };
  db.close();
  conn.close();
  emit("DONE", done);
  process.exit(0);
}

try {
  if (mode === "run") await run();
  else if (mode === "recover") await recover();
  else throw new Error(`Unknown mode: ${mode}`);
} catch (err) {
  emit("ERROR", { message: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  process.exit(2);
}
