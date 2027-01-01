import {
  type FavoriteDirectory,
  type RecoverabilityInput,
  type SessionProfiles,
  assessRecoverability,
} from "../src/main/services/transfer/transfer-recovery-endpoint";
import type { InterruptedTransfer, JournalEndpoint } from "../src/shared/transfer/transfer-recovery.types";
import { TransferJournal, TransferJournalError } from "../src/main/services/transfer/transfer-journal";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { notRecoverableMessage, recoveryBlockMessage } from "../src/shared/transfer/transfer-recovery.utils";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type Database from "better-sqlite3";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { initializeDatabase } from "../src/main/services/database-schema";
import { join } from "node:path";
import { openTestDatabase } from "./test-database";
import { tmpdir } from "node:os";

const PASSWORD = "hunter2-very-secret";
const PASSPHRASE = "key-passphrase-secret";
const KEY_PATH = "/Users/crane/.ssh/id_secret_key";

let dir: string;
let dbFile: string;
let db: Database.Database;
let favorites: Favorite[];
let profiles: Map<string, ConnectProfile>;

const directory: FavoriteDirectory = { listFavorites: () => favorites.map((favorite) => ({ ...favorite })) };
const sessions: SessionProfiles = {
  profileOf: (sessionId) => {
    const profile = profiles.get(sessionId);
    if (!profile) throw new Error("Session not found");
    return structuredClone(profile);
  },
};

function openDb(): Database.Database {
  const opened = openTestDatabase(dbFile);
  initializeDatabase(opened);
  return opened;
}

function favorite(overrides: Partial<Favorite> = {}): Favorite {
  return {
    id: crypto.randomUUID(),
    name: "Server",
    protocol: "sftp",
    host: "files.example.test",
    port: 22,
    username: "crane",
    authMethod: "password",
    secretStored: true,
    colorLabel: "none",
    sortOrder: favorites.length,
    createdAt: 1,
    ...overrides,
  };
}

function profileFor(fav: Favorite, overrides: Partial<ConnectProfile> = {}): ConnectProfile {
  return {
    protocol: fav.protocol,
    host: fav.host,
    port: fav.port,
    username: fav.username,
    auth: { method: "password", password: PASSWORD },
    ...(fav.tlsRejectUnauthorized !== undefined ? { tlsRejectUnauthorized: fav.tlsRejectUnauthorized } : {}),
    ...overrides,
  };
}

/** Save a favorite and open a live session on it. */
function connect(
  overrides: Partial<Favorite> = {},
  profileOverrides: Partial<ConnectProfile> = {},
): { favorite: Favorite; sessionId: string } {
  const fav = favorite(overrides);
  favorites.push(fav);
  const sessionId = `session-${crypto.randomUUID()}`;
  profiles.set(sessionId, profileFor(fav, profileOverrides));
  return { favorite: fav, sessionId };
}

function upload(sessionId: string): RecoverabilityInput {
  return { operation: "copy", origin: "selection", from: { kind: "local" }, to: { kind: "sftp", sessionId } };
}

function bind(input: RecoverabilityInput): { from: JournalEndpoint; to: JournalEndpoint } {
  const result = assessRecoverability(input, sessions, directory);
  if (!result.recoverable) throw new Error(`Not recoverable: ${result.reason.code}`);
  return { from: result.from, to: result.to };
}

function newJob(journal: TransferJournal, endpoints: { from: JournalEndpoint; to: JournalEndpoint }): string {
  return journal.createJob({
    ...endpoints,
    sourceBase: "/Users/crane/Documents",
    destDir: "/srv/upload",
    names: ["photos", "notes.txt"],
    options: { verification: "sha256" },
  });
}

function only(list: InterruptedTransfer[]): InterruptedTransfer {
  expect(list).toHaveLength(1);
  return list[0];
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "crane-journal-"));
  dbFile = join(dir, "crane.db");
  db = openDb();
  favorites = [];
  profiles = new Map();
});

afterEach(() => {
  if (db.open) db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("schema", () => {
  test("adds the journal tables without touching existing tables or rows", () => {
    // A database from before this feature: the same schema minus the journal.
    db.exec("DROP TABLE transfer_jobs; DROP TABLE transfer_job_files;");
    db.prepare(
      `INSERT INTO favorites (id, name, protocol, host, port, username, auth_method, created_at)
       VALUES ('f1', 'Web', 'sftp', 'h', 22, 'u', 'password', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO transfer_history (direction, source, dest, status, started_at) VALUES ('upload', 's', 'd', 'completed', 1)`,
    ).run();
    db.prepare("INSERT INTO preferences (key, value) VALUES ('theme', 'dark')").run();
    const tablesBefore = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    const rowsBefore = ["favorites", "transfer_history", "preferences"].map((table) =>
      db.prepare(`SELECT * FROM ${table}`).all(),
    );

    initializeDatabase(db);
    initializeDatabase(db);

    const tablesAfter = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    const journalTables = new Set(["transfer_jobs", "transfer_job_files"]);
    // Journal tables plus their implicit primary-key indexes.
    const isJournal = (name: string): boolean => [...journalTables].some((table) => name.includes(table));
    expect(tablesAfter.filter((table) => !isJournal(table.name))).toEqual(tablesBefore);
    expect(tablesAfter.filter((table) => journalTables.has(table.name)).map((table) => table.name)).toEqual([
      "transfer_job_files",
      "transfer_jobs",
    ]);
    expect(["favorites", "transfer_history", "preferences"].map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(
      rowsBefore,
    );
  });

  test("rerunning the migration keeps journal rows", () => {
    const journal = new TransferJournal(db, directory);
    const id = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    initializeDatabase(db);
    expect(new TransferJournal(db, directory).loadForExecution(id).ok).toBe(true);
  });
});

describe("durable records", () => {
  test("a reopened database lists pending jobs with their manifest and recorded progress", () => {
    const { favorite: fav, sessionId } = connect();
    const journal = new TransferJournal(db, directory, () => 1_000);
    const id = newJob(journal, bind(upload(sessionId)));
    journal.recordManifest(id, [
      { relPath: "photos", kind: "dir", finalPath: "/srv/upload/photos" },
      { relPath: "photos/a.jpg", kind: "file", size: 100, mtimeMs: 5, finalPath: "/srv/upload/photos/a.jpg" },
      { relPath: "photos/b.jpg", kind: "file", size: 50, mtimeMs: 6, finalPath: "/srv/upload/photos/b.jpg" },
      { relPath: "notes.txt", kind: "file", size: 7, mtimeMs: 7, state: "skipped" },
    ]);
    journal.updateFile(id, "photos/a.jpg", { state: "completed" });
    journal.updateFile(id, "photos/b.jpg", { state: "copying", stagingPath: "/srv/upload/photos/.b.jpg.crane-part-1" });
    const finished = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    journal.setJobState(finished, "completed");
    const canceled = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    journal.setJobState(canceled, "canceled");
    db.close();

    db = openDb();
    const reopened = new TransferJournal(db, directory);
    const job = only(reopened.listInterrupted());
    expect(job).toMatchObject({
      status: "reviewable",
      id,
      state: "active",
      from: { kind: "local" },
      to: {
        kind: "favorite",
        favoriteId: fav.id,
        protocol: "sftp",
        host: fav.host,
        port: 22,
        username: "crane",
        security: { kind: "sshHostKey" },
      },
      sourceBase: "/Users/crane/Documents",
      destDir: "/srv/upload",
      names: ["photos", "notes.txt"],
      options: { verification: "sha256" },
      progress: { totalFiles: 2, completedFiles: 1, totalBytes: 150, completedBytes: 100 },
      createdAt: 1_000,
    });
    expect(id).toMatch(/^[0-9a-f-]{36}$/);

    const loaded = reopened.loadForExecution(id);
    if (!loaded.ok) throw new Error(loaded.reason);
    expect(loaded.job.files.map((file) => [file.relPath, file.kind, file.state, file.stagingPath])).toEqual([
      ["notes.txt", "file", "skipped", null],
      ["photos", "dir", "pending", null],
      ["photos/a.jpg", "file", "completed", null],
      ["photos/b.jpg", "file", "copying", "/srv/upload/photos/.b.jpg.crane-part-1"],
    ]);
    expect(reopened.loadForExecution(finished)).toEqual({ ok: false, reason: "terminal" });
    expect(reopened.loadForExecution(canceled)).toEqual({ ok: false, reason: "terminal" });
  });

  test("a job interrupted while listing its source keeps the enumerating state", () => {
    const journal = new TransferJournal(db, directory);
    const id = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    expect(only(journal.listInterrupted())).toMatchObject({ id, state: "enumerating", progress: { totalFiles: 0 } });
  });

  test("the manifest is saved once and all-or-nothing", () => {
    const journal = new TransferJournal(db, directory);
    const id = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    expect(() =>
      journal.recordManifest(id, [
        { relPath: "notes.txt", kind: "file", size: 1 },
        { relPath: "photos/../../etc/passwd", kind: "file", size: 1 },
      ]),
    ).toThrow(TransferJournalError);
    expect(db.prepare("SELECT COUNT(*) AS n FROM transfer_job_files").get()).toEqual({ n: 0 });
    expect(() => journal.recordManifest(id, [{ relPath: "other/file", kind: "file" }])).toThrow(TransferJournalError);

    journal.recordManifest(id, [{ relPath: "notes.txt", kind: "file", size: 1 }]);
    expect(() => journal.recordManifest(id, [{ relPath: "photos/x", kind: "file" }])).toThrow(
      "The transfer manifest was already saved",
    );
    expect(() => journal.updateFile(id, "photos/missing", { state: "completed" })).toThrow(TransferJournalError);
  });

  test("a failed database write surfaces as a journal error", () => {
    const journal = new TransferJournal(db, directory);
    const id = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    db.exec("CREATE TRIGGER disk_full BEFORE INSERT ON transfer_job_files BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    let error: unknown;
    try {
      journal.recordManifest(id, [{ relPath: "notes.txt", kind: "file" }]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(TransferJournalError);
    expect((error as TransferJournalError).code).toBe("EJOURNAL");
    expect(only(journal.listInterrupted())).toMatchObject({ state: "enumerating" });
  });

  test("discard keeps a job that owns staging files as cleanupPending", () => {
    const journal = new TransferJournal(db, directory);
    const clean = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    const staged = newJob(journal, { from: { kind: "local" }, to: { kind: "local" } });
    journal.recordManifest(staged, [{ relPath: "notes.txt", kind: "file", size: 1 }]);
    journal.updateFile(staged, "notes.txt", { state: "copying", stagingPath: "/srv/upload/.notes.txt.crane-part-9" });

    expect(journal.discard(clean)).toEqual({ removed: true });
    expect(journal.discard(staged)).toEqual({ removed: false });
    expect(only(journal.listInterrupted())).toMatchObject({ id: staged, state: "cleanupPending" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM transfer_jobs WHERE id = ?").get(clean)).toEqual({ n: 0 });
  });
});

describe("unreadable records", () => {
  function insertRaw(overrides: Record<string, unknown> = {}, files: Record<string, unknown>[] = []): string {
    const row = {
      id: crypto.randomUUID(),
      record_version: 1,
      state: "active",
      operation: "copy",
      source_endpoint: JSON.stringify({ kind: "local" }),
      dest_endpoint: JSON.stringify({ kind: "local" }),
      source_base: "/a",
      dest_dir: "/b",
      names: JSON.stringify(["x"]),
      options: JSON.stringify({ verification: "metadata" }),
      created_at: 1,
      updated_at: 1,
      ...overrides,
    };
    db.prepare(
      `INSERT INTO transfer_jobs VALUES (@id, @record_version, @state, @operation, @source_endpoint, @dest_endpoint,
         @source_base, @dest_dir, @names, @options, @created_at, @updated_at)`,
    ).run(row);
    for (const file of files) {
      db.prepare(
        `INSERT INTO transfer_job_files VALUES (@job_id, @rel_path, @kind, @state, @size, @mtime_ms, @final_path,
           @staging_path, @expected_digest, @updated_at)`,
      ).run({
        job_id: row.id,
        rel_path: "x",
        kind: "file",
        state: "pending",
        size: 1,
        mtime_ms: 1,
        final_path: null,
        staging_path: null,
        expected_digest: null,
        updated_at: 1,
        ...file,
      });
    }
    return row.id as string;
  }

  const fav = { kind: "favorite", favoriteId: "f", protocol: "sftp", host: "h", port: 22, username: "u" };
  const malformedCases: [string, Record<string, unknown>, Record<string, unknown>[]?][] = [
    ["a non-JSON endpoint", { dest_endpoint: "{not json" }],
    ["an endpoint with an extra field", { dest_endpoint: JSON.stringify({ kind: "local", password: "x" }) }],
    [
      "a favorite endpoint carrying a secret",
      { dest_endpoint: JSON.stringify({ ...fav, security: { kind: "sshHostKey" }, auth: { password: "x" } }) },
    ],
    [
      "a security policy that does not fit the protocol",
      { dest_endpoint: JSON.stringify({ ...fav, protocol: "ftps", security: { kind: "plaintext" } }) },
    ],
    ["an S3 endpoint", { dest_endpoint: JSON.stringify({ ...fav, protocol: "s3", security: { kind: "plaintext" } }) }],
    ["an unknown job state", { state: "teleporting" }],
    ["an unknown operation", { operation: "move" }],
    ["a version of zero", { record_version: 0 }],
    ["a text version", { record_version: "one" }],
    ["a relative source base", { source_base: "relative/path" }],
    ["a name with a slash", { names: JSON.stringify(["a/b"]) }],
    ["no names", { names: JSON.stringify([]) }],
    ["unknown copy options", { options: JSON.stringify({ verification: "crc" }) }],
    ["a non-UUID id", { id: "t1" }],
    ["a file escaping its root", {}, [{ rel_path: "x/../../etc/passwd" }]],
    ["a file outside the selection", {}, [{ rel_path: "y/file" }]],
    ["an unknown file state", {}, [{ state: "half-done" }]],
    ["a relative staging path", {}, [{ staging_path: "part" }]],
    ["a negative size", {}, [{ size: -1 }]],
  ];

  for (const [name, overrides, files] of malformedCases) {
    test(`${name} is listed as malformed and never runs`, () => {
      const id = insertRaw(overrides, files);
      const journal = new TransferJournal(db, directory);
      expect(only(journal.listInterrupted())).toMatchObject({
        status: "unreadable",
        id,
        reason: "malformed",
      });
      expect(journal.loadForExecution(id)).toEqual({ ok: false, reason: "malformed" });
      expect(journal.discard(id)).toEqual({ removed: true });
      expect(journal.listInterrupted()).toEqual([]);
    });
  }

  test("a record from a newer version is listed but never runs", () => {
    const id = insertRaw({ record_version: 2, state: "a-future-state", dest_endpoint: JSON.stringify({ kind: "future" }) }, [
      { staging_path: "/b/.x.crane-part", state: "copying" },
    ]);
    const journal = new TransferJournal(db, directory);
    expect(only(journal.listInterrupted())).toEqual({ status: "unreadable", id, reason: "newerVersion", recordVersion: 2 });
    expect(journal.loadForExecution(id)).toEqual({ ok: false, reason: "newerVersion" });
    // Its staging paths are not trusted for cleanup; discard just forgets it.
    expect(journal.discard(id)).toEqual({ removed: true });
  });

  test("the journal refuses to write an endpoint with extra fields", () => {
    const journal = new TransferJournal(db, directory);
    const leaky = { kind: "local", password: PASSWORD } as unknown as JournalEndpoint;
    expect(() => newJob(journal, { from: leaky, to: { kind: "local" } })).toThrow(TransferJournalError);
    expect(db.prepare("SELECT COUNT(*) AS n FROM transfer_jobs").get()).toEqual({ n: 0 });
  });
});

describe("no secrets", () => {
  test("rows hold no password, passphrase, key path, S3 secret, or session id", () => {
    const password = connect({ protocol: "sftp" });
    const key = connect(
      { protocol: "scp", authMethod: "key", privateKeyPath: KEY_PATH },
      { auth: { method: "key", keyPath: KEY_PATH, passphrase: PASSPHRASE } },
    );
    const ftps = connect({ protocol: "ftps", port: 21, tlsRejectUnauthorized: false });
    const journal = new TransferJournal(db, directory);
    const ids = [
      newJob(
        journal,
        bind({
          operation: "copy",
          origin: "selection",
          from: { kind: "sftp", sessionId: password.sessionId },
          to: { kind: "sftp", sessionId: key.sessionId },
        }),
      ),
      newJob(journal, bind(upload(ftps.sessionId))),
    ];
    for (const id of ids) {
      journal.recordManifest(id, [{ relPath: "notes.txt", kind: "file", size: 1, finalPath: "/srv/upload/notes.txt" }]);
      journal.updateFile(id, "notes.txt", {
        state: "commitIntent",
        stagingPath: "/srv/upload/.notes.crane-part",
        expectedDigest: "abc",
      });
    }

    const dump = JSON.stringify([
      db.prepare("SELECT * FROM transfer_jobs").all(),
      db.prepare("SELECT * FROM transfer_job_files").all(),
    ]);
    for (const secret of [PASSWORD, PASSPHRASE, KEY_PATH, password.sessionId, key.sessionId, ftps.sessionId]) {
      expect(dump).not.toContain(secret);
    }
    for (const field of ["auth", "password", "passphrase", "keyPath", "secret", "sessionId"]) {
      expect(dump).not.toContain(`\\"${field}\\"`);
    }
    expect(JSON.stringify(journal.listInterrupted())).not.toContain(PASSWORD);
  });
});

describe("eligibility", () => {
  test("local, SFTP, SCP, FTP and FTPS copies on saved favorites are recoverable", () => {
    expect(
      assessRecoverability(
        { operation: "copy", origin: "selection", from: { kind: "local" }, to: { kind: "local" } },
        sessions,
        directory,
      ),
    ).toEqual({
      recoverable: true,
      from: { kind: "local" },
      to: { kind: "local" },
    });
    const cases = [
      { protocol: "sftp", security: { kind: "sshHostKey" } },
      { protocol: "scp", security: { kind: "sshHostKey" } },
      { protocol: "ftp", security: { kind: "plaintext" } },
      { protocol: "ftps", security: { kind: "tls", rejectUnauthorized: true } },
      { protocol: "ftps-implicit", security: { kind: "tls", rejectUnauthorized: true } },
    ] as const;
    for (const { protocol, security } of cases) {
      const { favorite: fav, sessionId } = connect({ protocol, host: `${protocol}.example.test` });
      const result = assessRecoverability(upload(sessionId), sessions, directory);
      expect(result).toEqual({
        recoverable: true,
        from: { kind: "local" },
        to: {
          kind: "favorite",
          favoriteId: fav.id,
          protocol,
          host: fav.host,
          port: fav.port,
          username: fav.username,
          security,
        },
      });
    }
    // Remote to remote, between two favorites.
    const a = connect({ host: "a.example.test" });
    const b = connect({ protocol: "ftp", host: "b.example.test", port: 21 });
    const remote = assessRecoverability(
      {
        operation: "copy",
        origin: "selection",
        from: { kind: "sftp", sessionId: a.sessionId },
        to: { kind: "sftp", sessionId: b.sessionId },
      },
      sessions,
      directory,
    );
    expect(remote.recoverable).toBe(true);
  });

  test("S3, SMB and WebDAV are not recoverable", () => {
    for (const protocol of ["s3", "smb", "webdav", "webdavs"] as const) {
      const { sessionId } = connect({ protocol, host: `${protocol}.example.test` });
      const result = assessRecoverability(upload(sessionId), sessions, directory);
      expect(result).toEqual({ recoverable: false, reason: { code: "unsupportedProtocol", protocol } });
    }
  });

  test("an unsaved session is not recoverable", () => {
    const sessionId = "quick-connect";
    profiles.set(sessionId, {
      protocol: "sftp",
      host: "h",
      port: 22,
      username: "u",
      auth: { method: "password", password: PASSWORD },
    });
    expect(assessRecoverability(upload(sessionId), sessions, directory)).toEqual({
      recoverable: false,
      reason: { code: "unsavedSession" },
    });
    expect(assessRecoverability(upload("closed"), sessions, directory)).toEqual({
      recoverable: false,
      reason: { code: "sessionUnavailable" },
    });
  });

  test("a session whose certificate check differs from its favorite is not recoverable", () => {
    const { sessionId } = connect({ protocol: "ftps", port: 21 }, { tlsRejectUnauthorized: false });
    expect(assessRecoverability(upload(sessionId), sessions, directory)).toEqual({
      recoverable: false,
      reason: { code: "securityDiffers" },
    });
  });

  test("Compare Folders copies, moves, deletes and editor uploads are not recoverable", () => {
    const { sessionId } = connect();
    expect(
      assessRecoverability({ ...upload(sessionId), origin: "comparison" } as RecoverabilityInput, sessions, directory),
    ).toEqual({
      recoverable: false,
      reason: { code: "comparisonCopy" },
    });
    for (const operation of ["move", "delete", "editorUpload"] as const) {
      expect(assessRecoverability({ operation }, sessions, directory)).toEqual({
        recoverable: false,
        reason: { code: "unsupportedOperation", operation },
      });
    }
  });

  test("every reason has a message the UI can show", () => {
    const reasons = [
      { code: "unsupportedProtocol", protocol: "s3" },
      { code: "unsupportedProtocol", protocol: "webdavs" },
      { code: "unsavedSession" },
      { code: "securityDiffers" },
      { code: "sessionUnavailable" },
      { code: "comparisonCopy" },
      { code: "unsupportedOperation", operation: "move" },
      { code: "unsupportedOperation", operation: "delete" },
      { code: "unsupportedOperation", operation: "editorUpload" },
    ] as const;
    const messages = reasons.map((reason) => notRecoverableMessage(reason));
    expect(messages.every((message) => message.length > 0)).toBe(true);
    expect(new Set(messages).size).toBe(messages.length);
    for (const code of ["favoriteMissing", "identityChanged", "securityChanged"] as const) {
      expect(recoveryBlockMessage({ side: "destination", code })).toContain("destination");
    }
  });
});

describe("favorite binding", () => {
  function jobOn(overrides: Partial<Favorite> = {}): { journal: TransferJournal; id: string; favorite: Favorite } {
    const { favorite: fav, sessionId } = connect(overrides);
    const journal = new TransferJournal(db, directory);
    const id = newJob(journal, bind(upload(sessionId)));
    journal.recordManifest(id, [{ relPath: "notes.txt", kind: "file", size: 1 }]);
    return { journal, id, favorite: fav };
  }

  function editFavorite(id: string, changes: Partial<Favorite>): void {
    favorites = favorites.map((fav) => (fav.id === id ? { ...fav, ...changes } : fav));
  }

  test("an unchanged favorite stays reviewable after cosmetic edits", () => {
    const { journal, id, favorite: fav } = jobOn();
    editFavorite(fav.id, { name: "Renamed", note: "moved to the new rack", colorLabel: "red", remotePath: "/elsewhere" });
    expect(only(journal.listInterrupted()).status).toBe("reviewable");
    expect(journal.loadForExecution(id).ok).toBe(true);
  });

  const changes: [string, Partial<Favorite>][] = [
    ["host", { host: "other.example.test" }],
    ["port", { port: 2222 }],
    ["username", { username: "root" }],
    ["protocol", { protocol: "scp" }],
  ];
  for (const [field, change] of changes) {
    test(`editing the favorite's ${field} blocks recovery`, () => {
      const { journal, id, favorite: fav } = jobOn();
      editFavorite(fav.id, change);
      expect(only(journal.listInterrupted())).toMatchObject({
        status: "blocked",
        blocks: [{ side: "destination", code: "identityChanged" }],
      });
      expect(journal.loadForExecution(id)).toEqual({
        ok: false,
        reason: "blocked",
        blocks: [{ side: "destination", code: "identityChanged" }],
      });
    });
  }

  test("removing the favorite blocks recovery even when another favorite matches the old endpoint", () => {
    const { journal, id, favorite: fav } = jobOn();
    favorites = favorites.filter((entry) => entry.id !== fav.id);
    favorites.push({ ...fav, id: crypto.randomUUID(), name: "Look-alike" });
    const blocks = [{ side: "destination", code: "favoriteMissing" }];
    expect(only(journal.listInterrupted())).toMatchObject({ status: "blocked", blocks, to: { favoriteId: fav.id } });
    expect(journal.loadForExecution(id)).toEqual({ ok: false, reason: "blocked", blocks });
  });

  test("changing the favorite's certificate check blocks recovery", () => {
    const { journal, id, favorite: fav } = jobOn({ protocol: "ftps", port: 21 });
    editFavorite(fav.id, { tlsRejectUnauthorized: false });
    const blocks = [{ side: "destination", code: "securityChanged" }];
    expect(only(journal.listInterrupted())).toMatchObject({ status: "blocked", blocks });
    expect(journal.loadForExecution(id)).toEqual({ ok: false, reason: "blocked", blocks });
    // Turning the check back on restores the recorded policy.
    editFavorite(fav.id, { tlsRejectUnauthorized: true });
    expect(journal.loadForExecution(id).ok).toBe(true);
  });

  test("a favorite moved to an unsupported protocol blocks recovery", () => {
    const { journal, favorite: fav } = jobOn();
    editFavorite(fav.id, { protocol: "webdav" });
    expect(only(journal.listInterrupted())).toMatchObject({ status: "blocked", blocks: [{ code: "identityChanged" }] });
  });
});
