import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import type { JournalEndpoint } from "../src/shared/transfer/transfer-recovery.types";
import { Readable } from "node:stream";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferJournal } from "../src/main/services/transfer/transfer-journal";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { TransferRecoveryService } from "../src/main/services/transfer/transfer-recovery-service";
import { localPath } from "../src/shared/path/path.utils";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { openTestDatabase } from "./test-database";
import { tmpdir } from "node:os";

// Paths in the form the app uses, so they compare equal to what it reports on any OS.
const { join } = localPath;

const dir = mkdtempSync(join(tmpdir(), "crane-transfer-history-"));
const databaseFile = join(dir, "crane.db");

const sessions = { status: () => "connected", transferConcurrency: () => 1 } as unknown as SessionManager;

let db: Database.Database;
let recordTransferHistory: typeof import("../src/main/services/transfer/transfer-history").recordTransferHistory;
let transferDirection: typeof import("../src/main/services/transfer/transfer-history").transferDirection;

beforeAll(async () => {
  db = openTestDatabase(databaseFile);
  const { initializeDatabase } = await import("../src/main/services/database-schema");
  initializeDatabase(db);
  mock.module("../src/main/services/database", () => ({ getDb: () => db }));
  ({ recordTransferHistory, transferDirection } = await import("../src/main/services/transfer/transfer-history"));
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  mock.restore();
});

function pacedSource(local: TransferEndpoint): TransferEndpoint {
  let paced = false;
  return wrap(local, {
    createReadStream: async (path, options) => {
      const stream = await local.createReadStream(path, options);
      return Readable.from(
        (async function* () {
          for await (const chunk of stream) {
            yield chunk;
            if (!paced) {
              paced = true;
              await new Promise((resolve) => setTimeout(resolve, 40));
            }
          }
        })(),
      );
    },
  });
}

function wrap(endpoint: TransferEndpoint, overrides: Partial<TransferEndpoint>): TransferEndpoint {
  return new Proxy(endpoint, {
    get(target, key) {
      const value = key in overrides ? Reflect.get(overrides, key) : Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function runUpload(
  source: TransferEndpoint,
  dest: TransferEndpoint,
  sourceBase: string,
  destDir: string,
  names: string[],
): Promise<TransferJobSnapshot> {
  return new Promise((resolve) => {
    const queue = new TransferQueue(
      sessions,
      {
        onUpdate: () => {},
        onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
        record: (job, request) => {
          recordTransferHistory(job, request);
          resolve(job);
        },
      },
      1,
      (_sessions, ref) => (ref.kind === "local" ? source : dest),
    );
    queue.enqueue({
      from: { kind: "local" },
      to: { kind: "sftp", sessionId: "test" },
      sourceBase,
      destDir,
      names,
    });
  });
}

test("records real timestamps, direction, and structured endpoints for an upload", async () => {
  const root = mkdtempSync(join(tmpdir(), "crane-history-run-"));
  const sourceDir = join(root, "source");
  const destDir = join(root, "dest");
  mkdirSync(sourceDir);
  mkdirSync(destDir);
  const payload = Buffer.alloc(256 * 1024, 7);
  writeFileSync(join(sourceDir, "a"), payload);
  const local = makeEndpoint(sessions, { kind: "local" });
  try {
    const snapshot = await runUpload(pacedSource(local), local, sourceDir, destDir, ["a"]);
    const row = db
      .prepare(
        `SELECT direction, source, dest, bytes, status, error, started_at, finished_at
         FROM transfer_history ORDER BY id DESC LIMIT 1`,
      )
      .get() as {
      direction: string;
      source: string;
      dest: string;
      bytes: number;
      status: string;
      error: string | null;
      started_at: number;
      finished_at: number;
    };

    expect(snapshot.state).toBe("completed");
    expect(row.status).toBe("completed");
    expect(row.error).toBeNull();
    expect(row.bytes).toBe(payload.length);
    expect(row.started_at).toBe(snapshot.startedAt);
    expect(row.finished_at).toBeGreaterThan(row.started_at);
    expect(row.direction).toBe("upload");
    expect(JSON.parse(row.source)).toEqual({ kind: "local", path: sourceDir });
    expect(JSON.parse(row.dest)).toEqual({ kind: "sftp", sessionId: "test", path: destDir });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("derives direction from the endpoint kinds", () => {
  expect(transferDirection({ kind: "local" }, { kind: "sftp", sessionId: "x" })).toBe("upload");
  expect(transferDirection({ kind: "sftp", sessionId: "x" }, { kind: "local" })).toBe("download");
  expect(transferDirection({ kind: "sftp", sessionId: "a" }, { kind: "sftp", sessionId: "b" })).toBe("remote-to-remote");
  expect(transferDirection({ kind: "local" }, { kind: "local" })).toBe("local");
});

describe("with transfer recovery", () => {
  const FAVORITE: Favorite = {
    id: "fav-history",
    name: "Files",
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
    auth: { method: "password", password: "never-recorded" },
  };
  const directory = { listFavorites: () => [{ ...FAVORITE }] };

  function historyRows(): { status: string; source: string; dest: string; bytes: number; error: string | null }[] {
    return db.prepare("SELECT status, source, dest, bytes, error FROM transfer_history ORDER BY id").all() as {
      status: string;
      source: string;
      dest: string;
      bytes: number;
      error: string | null;
    }[];
  }

  /** Copy a 2 MiB file to the favorite (bytes on the local disk) and quit once half of it is read. */
  async function quitHalfway(root: string, recorded: TransferJobSnapshot[]): Promise<void> {
    const local = makeEndpoint(sessions, { kind: "local" });
    const journal = new TransferJournal(db, directory);
    let quitting: Promise<unknown> | undefined;
    const half = new Promise<void>((resolve) => {
      const source = wrap(local, {
        createReadStream: async (path, options) => {
          const stream = await local.createReadStream(path, options);
          return Readable.from(
            (async function* () {
              let read = 0;
              for await (const chunk of stream) {
                yield chunk;
                read += chunk.length;
                if (read >= 1024 * 1024 && !quitting) {
                  quitting = queue.suspend();
                  resolve();
                  return;
                }
              }
            })(),
          );
        },
      });
      const queue: TransferQueue = new TransferQueue(
        sessions,
        {
          onUpdate: () => {},
          onConflict: () => {},
          record: (job, request) => {
            recorded.push(job);
            recordTransferHistory(job, request);
          },
        },
        1,
        () => source,
        undefined,
        undefined,
        journal,
      );
      queue.enqueue(
        {
          from: { kind: "local" },
          to: { kind: "sftp", sessionId: "s1" },
          sourceBase: join(root, "source"),
          destDir: join(root, "dest"),
          names: ["big.bin"],
        },
        { journal: { from: { kind: "local" }, to: REMOTE } },
      );
    });
    await half;
    await quitting;
  }

  test("quitting keeps the job out of history; finishing it after a restart records one row", async () => {
    const root = mkdtempSync(join(tmpdir(), "crane-history-recovery-"));
    mkdirSync(join(root, "source"));
    mkdirSync(join(root, "dest"));
    const payload = Buffer.alloc(2 * 1024 * 1024, 9);
    writeFileSync(join(root, "source", "big.bin"), payload);
    const before = historyRows().length;
    try {
      const recorded: TransferJobSnapshot[] = [];
      await quitHalfway(root, recorded);
      // A suspended job is not finished: no history row, no record hook.
      expect(recorded).toEqual([]);
      expect(historyRows()).toHaveLength(before);

      // Next launch: a new queue and recovery service on new session ids.
      const journal = new TransferJournal(db, directory);
      const local = makeEndpoint(sessions, { kind: "local" });
      const live = new Set<string>();
      const finished: TransferJobSnapshot[] = [];
      const queue: TransferQueue = new TransferQueue(
        sessions,
        {
          onUpdate: () => {},
          onConflict: () => {},
          record: (job, request) => {
            finished.push(job);
            recordTransferHistory(job, request);
          },
        },
        1,
        () => local,
        undefined,
        undefined,
        journal,
      );
      const service = new TransferRecoveryService({
        journal,
        favorites: directory,
        sessions: {
          status: (id) => (live.has(id) ? "connected" : "disconnected"),
          profileOf: (id) => {
            if (!live.has(id)) throw new Error("Session not found");
            return structuredClone(PROFILE);
          },
          disconnect: (id) => live.delete(id),
        },
        connect: async () => {
          live.add("s7");
          return "s7";
        },
        openEndpoint: () => local,
        queue,
      });
      const [interrupted] = journal.listInterrupted();
      const reviewed = await service.review(interrupted.id, { destination: "one-time secret" });
      if (!reviewed.ok) throw new Error(JSON.stringify(reviewed.problem));
      const resumed = service.resume(interrupted.id, {});
      if (!resumed.ok) throw new Error(resumed.message);
      for (let i = 0; i < 500 && finished.length === 0; i++) await Bun.sleep(10);
      service.jobSettled(resumed.queueJobId);

      expect(finished.map((job) => job.state)).toEqual(["completed"]);
      const rows = historyRows().slice(before);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "completed", bytes: payload.length, error: null });
      // History names the session the copy finished on, and never a secret.
      expect(JSON.parse(rows[0].dest)).toEqual({ kind: "sftp", sessionId: "s7", path: join(root, "dest") });
      expect(JSON.stringify(rows)).not.toContain("one-time secret");
      expect(JSON.stringify(rows)).not.toContain("never-recorded");
      expect(readFileSync(join(root, "dest", "big.bin")).equals(payload)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
