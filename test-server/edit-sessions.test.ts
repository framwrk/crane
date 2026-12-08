import type { EditEvent, EditSessions as EditSessionsClass } from "../src/main/services/edit-sessions";
import {
  type EndpointStat,
  type TransferEndpoint,
  type TransferWriteStream,
} from "../src/main/services/transfer/transfer-endpoint";
import { Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PART_SUFFIX } from "../src/shared/transfer/transfer.constants";
import type { RecoveredEditsNotice } from "../src/shared/edit/edit.types";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { runCleanup } from "../src/main/services/cleanup";
import { tmpdir } from "node:os";

const REMOTE = "/remote/notes.txt";
const tempRoot = mkdtempSync(join(tmpdir(), "crane-edits-"));
let userDataRoot = "";

class FakeEndpoint implements TransferEndpoint {
  kind = "sftp" as const;
  files = new Map<string, Buffer>();
  parts = new Map<string, Buffer>();
  uploads: Buffer[] = [];
  removed: string[] = [];
  disposed = false;
  stallNextWrite = false;
  writeStarts = 0;
  setMetaCalls = 0;
  renameCalls = 0;
  setMetaDelayMs = 0;
  renameDelayMs = 0;
  onUpload: ((data: Buffer) => void) | null = null;

  async statOrNull(p: string): Promise<EndpointStat | null> {
    const data = this.files.get(p);
    if (!data) return null;
    return { size: data.length, mtimeMs: 0, mode: 0o100644, isDir: false, isSymlink: false };
  }

  async listNames(): Promise<string[]> {
    return [...this.files.keys()];
  }

  async listEntries(): Promise<{ name: string; stat: EndpointStat }[]> {
    return [];
  }

  async mkdirp(): Promise<void> {
    // The fake remote has no directories.
  }

  async createReadStream(p: string): Promise<Readable> {
    const data = this.files.get(p);
    if (!data) throw new Error(`Missing remote file: ${p}`);
    return Readable.from([data]);
  }

  async createWriteStream(_p: string, _mode?: number, options?: { signal?: AbortSignal }): Promise<TransferWriteStream> {
    this.writeStarts += 1;
    if (this.stallNextWrite) {
      this.stallNextWrite = false;
      const stalled = new Writable({
        write() {
          // Deliberately never calls back.
        },
      });
      options?.signal?.addEventListener("abort", () => stalled.destroy(new Error("Upload aborted")), { once: true });
      return stalled as TransferWriteStream;
    }
    const chunks: Buffer[] = [];
    return new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
      final: (callback) => {
        const data = Buffer.concat(chunks);
        this.parts.set(_p, data);
        this.uploads.push(data);
        this.onUpload?.(data);
        callback();
      },
    }) as TransferWriteStream;
  }

  async setMeta(): Promise<void> {
    this.setMetaCalls += 1;
    if (this.setMetaDelayMs > 0) await delay(this.setMetaDelayMs);
  }

  async renameReplacing(from: string, to: string): Promise<void> {
    this.renameCalls += 1;
    if (this.renameDelayMs > 0) await delay(this.renameDelayMs);
    const data = this.parts.get(from);
    if (!data) throw new Error(`Missing staged file: ${from}`);
    this.parts.delete(from);
    this.files.set(to, data);
  }

  async removeFile(p: string): Promise<void> {
    this.removed.push(p);
    this.parts.delete(p);
  }

  dispose(): void {
    this.disposed = true;
  }
}

let endpoint: FakeEndpoint;
let events: EditEvent[];
let notices: (RecoveredEditsNotice | null)[];
let editSessions: EditSessionsClass;
let EditSessions: typeof EditSessionsClass;
let onOpen: ((localPath: string) => void) | null;

mock.module("electron", () => ({
  app: {
    getPath: (name: string) => (name === "userData" ? userDataRoot : tempRoot),
  },
  shell: {
    openPath: async (localPath: string) => {
      if (localPath.startsWith(userDataRoot)) onOpen?.(localPath);
      return "";
    },
  },
}));
mock.module("../src/main/services/transfer/transfer-endpoint", () => ({
  makeEndpoint: () => endpoint,
}));

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for condition");
    await delay(10);
  }
}

function recoveredFolder(): string {
  return join(userDataRoot, "Recovered Edits", "server.example");
}

function recoveredFiles(): string[] {
  try {
    return readdirSync(recoveredFolder()).filter((name) => !name.endsWith(".source"));
  } catch {
    return [];
  }
}

function workingEntries(): string[] {
  try {
    return readdirSync(join(userDataRoot, "Edit Sessions"));
  } catch {
    return [];
  }
}

function recoveredManifest(): {
  version: number;
  items: Array<{
    id: string;
    server: string;
    remotePath: string;
    recoveredAt: string;
    fileName: string;
    recoveryPath: string;
    seen: boolean;
    sourcePath?: string;
  }>;
} {
  return JSON.parse(readFileSync(join(userDataRoot, "Recovered Edits", "manifest.json"), "utf8"));
}

beforeAll(async () => {
  ({ EditSessions } = await import("../src/main/services/edit-sessions"));
});

beforeEach(() => {
  endpoint = new FakeEndpoint();
  endpoint.files.set(REMOTE, Buffer.from("original"));
  events = [];
  notices = [];
  onOpen = null;
  userDataRoot = mkdtempSync(join(tmpdir(), "crane-userdata-"));
  editSessions = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    {
      saveDebounceMs: 250,
      pollIntervalMs: 20,
      uploadTimeoutMs: 300,
      stableTimeoutMs: 200,
      stableQuietMs: 120,
    },
    (notice) => notices.push(notice),
  );
});

afterEach(async () => {
  await editSessions.closeAll();
  rmSync(userDataRoot, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  mock.restore();
});

test("uploads saves made immediately as the external editor opens", async () => {
  const count = 50;
  onOpen = (localPath) => writeFileSync(localPath, "immediate edit");

  for (let i = 0; i < count; i++) await editSessions.open(`s${i}`, REMOTE);

  await waitFor(() => events.length === count);
  expect(endpoint.uploads.map((data) => data.toString())).toEqual(Array<string>(count).fill("immediate edit"));
  expect(events).toHaveLength(count);
  expect(events.every((event) => event.kind === "uploaded")).toBe(true);
});

test("an unchanged file is not uploaded after opening", async () => {
  await editSessions.open("s1", REMOTE);

  await delay(400);
  expect(endpoint.writeStarts).toBe(0);
  expect(events).toEqual([]);
});

test("polling continues after an editor removes and replaces the local file", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const replacement = `${localPath}.new`;
  writeFileSync(replacement, "replacement content");
  rmSync(localPath);
  await delay(60);
  renameSync(replacement, localPath);

  await waitFor(() => events.some((event) => event.kind === "uploaded"));
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("replacement content");
  expect(endpoint.uploads.map((data) => data.toString())).toEqual(["replacement content"]);
  expect(events).toHaveLength(1);
});

test("waits for a slow in-place writer and uploads only the final content", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const uploaded: string[] = [];
  let finalWritten = false;
  endpoint.onUpload = (data) => {
    expect(finalWritten).toBe(true);
    uploaded.push(data.toString());
  };

  writeFileSync(localPath, "partial");
  await delay(80);
  writeFileSync(localPath, "final stable content");
  finalWritten = true;

  await waitFor(() => uploaded.length > 0);
  await delay(350);
  expect(uploaded).toEqual(["final stable content"]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("final stable content");
});

test("a pending save at Close is recovered and never uploaded", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const tempDir = dirname(localPath);

  writeFileSync(localPath, "pending change");
  await delay(60);
  const entry = await editSessions.close(localPath);

  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(existsSync(tempDir)).toBe(true);
  expect(entry?.sourcePath).toBe(localPath);
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("pending change");
});

test("a per-session disconnect recovers an unuploaded save and publishes a notice", async () => {
  const localPath = await editSessions.open("s1", REMOTE);

  writeFileSync(localPath, "change before disconnect");
  await delay(60);
  await editSessions.closeSession("s1");

  expect(endpoint.uploads).toEqual([]);
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("change before disconnect");
  expect(notices.at(-1)?.count).toBe(1);
});

test("an in-flight upload aborted at Close never commits", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.stallNextWrite = true;

  writeFileSync(localPath, "stalled content");
  await waitFor(() => endpoint.writeStarts === 1);
  await editSessions.close(localPath);

  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.setMetaCalls).toBe(0);
  expect(endpoint.renameCalls).toBe(0);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("stalled content");
});

test("a Close during setMeta never starts the rename commit", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.setMetaDelayMs = 200;

  writeFileSync(localPath, "commit guard");
  await waitFor(() => endpoint.setMetaCalls === 1);
  await editSessions.close(localPath);

  expect(endpoint.setMetaCalls).toBe(1);
  expect(endpoint.renameCalls).toBe(0);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("commit guard");
});

test("an abort after the rename was issued keeps a recovery copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.renameDelayMs = 200;

  writeFileSync(localPath, "commit race");
  await waitFor(() => endpoint.renameCalls === 1);
  await editSessions.close(localPath);

  expect(endpoint.renameCalls).toBe(1);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("commit race");
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("commit race");
});

test("a save the poll has not seen yet is recovered at Close", async () => {
  const localPath = await editSessions.open("s1", REMOTE);

  writeFileSync(localPath, "unseen save");
  await editSessions.close(localPath);

  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("unseen save");
});

test("a slow in-place save at Close keeps the full final copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "slow ");

  const writing = (async () => {
    for (const chunk of ["in-place ", "save"]) {
      await delay(80);
      appendFileSync(localPath, chunk);
    }
  })();
  await delay(90);
  const closing = editSessions.close(localPath);
  await writing;
  await closing;

  expect(endpoint.uploads).toEqual([]);
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("slow in-place save");
});

test("recovery files, manifest and notice data agree", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "recover me");
  await editSessions.close(localPath);

  const notice = await editSessions.recoveredNotice();
  expect(notice).not.toBeNull();
  expect(notice?.count).toBe(1);
  expect(notice?.folder).toBe(join(userDataRoot, "Recovered Edits"));
  expect(notice?.ids).toHaveLength(1);

  const manifest = recoveredManifest();
  expect(manifest.version).toBe(1);
  expect(manifest.items).toHaveLength(1);
  const item = manifest.items[0];
  expect(item.server).toBe("server.example");
  expect(item.remotePath).toBe(REMOTE);
  expect(item.seen).toBe(false);
  expect(item.fileName).toMatch(/notes\.txt$/);
  expect(item.recoveryPath).toBe(join(recoveredFolder(), item.fileName));
  expect(existsSync(item.recoveryPath)).toBe(true);
  expect(Number.isNaN(Date.parse(item.recoveredAt))).toBe(false);
  expect(readFileSync(item.recoveryPath, "utf8")).toBe("recover me");

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  expect((await relaunched.recoveredNotice())?.ids).toEqual(notice?.ids);

  await relaunched.dismissRecovered(notice!.ids);
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(recoveredManifest().items[0].seen).toBe(true);
});

test("a save made just before shutdown never starts an upload and returns within the bound", async () => {
  editSessions = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 60_000, pollIntervalMs: 60_000, uploadTimeoutMs: 60_000 },
  );
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.stallNextWrite = true;

  writeFileSync(localPath, "save before shutdown");
  const started = Date.now();
  const recovered = await editSessions.closeAll();
  const elapsed = Date.now() - started;

  expect(elapsed).toBeLessThan(3_000);
  expect(endpoint.writeStarts).toBe(0);
  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(recovered).toHaveLength(1);
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("save before shutdown");
});

test("concurrent disconnect and shutdown close recover exactly once", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "single recovery");

  const [sessionEntries, allEntries] = await Promise.all([editSessions.closeSession("s1"), editSessions.closeAll()]);

  expect(new Set([...sessionEntries, ...allEntries].map((entry) => entry.id)).size).toBe(1);
  expect(recoveredFiles()).toHaveLength(1);
  expect(recoveredManifest().items).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("single recovery");
  expect(existsSync(dirname(localPath))).toBe(true);
  expect(endpoint.disposed).toBe(true);
});

test("concurrent shutdown and disconnect close recover exactly once", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "single recovery reversed");

  const [allEntries, sessionEntries] = await Promise.all([editSessions.closeAll(), editSessions.closeSession("s1")]);

  expect(new Set([...allEntries, ...sessionEntries].map((entry) => entry.id)).size).toBe(1);
  expect(recoveredFiles()).toHaveLength(1);
  expect(recoveredManifest().items).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("single recovery reversed");
  expect(existsSync(dirname(localPath))).toBe(true);
});

test("a stalled upload times out, cleans up its part, and allows the next save", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.stallNextWrite = true;

  writeFileSync(localPath, "stalled content");
  await waitFor(() => events.some((event) => event.kind === "error"));

  expect(events.find((event) => event.kind === "error")?.message).toContain("timed out");
  expect(endpoint.removed).toHaveLength(1);
  expect(endpoint.removed[0]).toMatch(/^\/remote\/\.crane-.+\.crane-part$/);
  expect(endpoint.uploads).toEqual([]);

  writeFileSync(localPath, "recovered content");
  await waitFor(() => endpoint.uploads.length === 1);
  expect(endpoint.uploads[0]?.toString()).toBe("recovered content");
});

test("beginShutdown aborts a running upload before Close starts", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.stallNextWrite = true;
  writeFileSync(localPath, "running upload");
  await waitFor(() => endpoint.writeStarts === 1);

  editSessions.beginShutdown();
  await waitFor(() => endpoint.removed.length === 1);

  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  await editSessions.closeAll();
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("running upload");
});

test("shutdown during transfer cleanup never starts a pending upload and keeps the copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "save during shutdown");
  await delay(100);

  editSessions.beginShutdown();
  let transfersDone = false;
  await runCleanup(
    {
      shutdownTransfers: async () => {
        await delay(300);
        transfersDone = true;
        return { timedOut: false, remaining: 0 };
      },
      closeTerminals: () => {},
      pendingEdits: () => editSessions.pendingCount(),
      closeEdits: () => editSessions.closeAll(),
      disconnectAll: () => {},
      log: () => {},
    },
    5_000,
  );

  expect(transfersDone).toBe(true);
  expect(endpoint.writeStarts).toBe(0);
  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(recoveredFiles()).toHaveLength(1);
  expect(readFileSync(join(recoveredFolder(), recoveredFiles()[0]), "utf8")).toBe("save during shutdown");
});

test("endShutdown lets a reopened window upload again", async () => {
  editSessions.beginShutdown();
  editSessions.endShutdown();

  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "after reopen");
  await waitFor(() => events.some((event) => event.kind === "uploaded"));
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("after reopen");
});

test("same-named edits recover to distinct copies and manifest entries", async () => {
  endpoint.files.set("/remote/a/config.yml", Buffer.from("a"));
  endpoint.files.set("/remote/b/config.yml", Buffer.from("b"));
  const first = await editSessions.open("s1", "/remote/a/config.yml");
  const second = await editSessions.open("s1", "/remote/b/config.yml");
  writeFileSync(first, "first copy");
  writeFileSync(second, "second copy");

  await editSessions.closeAll();

  const files = recoveredFiles();
  expect(files).toHaveLength(2);
  expect(files.map((name) => readFileSync(join(recoveredFolder(), name), "utf8")).sort()).toEqual([
    "first copy",
    "second copy",
  ]);
  const manifest = recoveredManifest();
  expect(manifest.items).toHaveLength(2);
  expect(new Set(manifest.items.map((item) => item.recoveryPath)).size).toBe(2);
});

test("closeAll awaits a recovery already started by Disconnect", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "disconnect race");

  const disconnecting = editSessions.closeSession("s1");
  await delay(20);
  const recovered = await editSessions.closeAll();
  await disconnecting;

  expect(recovered).toHaveLength(1);
  expect(recoveredFiles()).toHaveLength(1);
  expect(recoveredManifest().items).toHaveLength(1);
});

test("a paused writer keeps its source and the next launch refreshes the copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const workingDir = dirname(localPath);
  writeFileSync(localPath, "first part");

  void (async () => {
    await delay(120);
    appendFileSync(localPath, " second part");
    await delay(180);
    appendFileSync(localPath, " final part");
  })();
  const entry = await editSessions.close(localPath);
  await delay(400);

  expect(entry?.sourcePath).toBe(localPath);
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
  expect(recoveredManifest().items[0]?.sourcePath).toBe(localPath);

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  const manifest = recoveredManifest();
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.id).toBe(entry!.id);
  expect(manifest.items[0]?.recoveryPath).toBe(entry!.recoveryPath);
  expect(manifest.items[0]?.sourcePath).toBe(localPath);
  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("first part second part final part");
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(workingDir)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
});

test("a writer still appending at reconcile keeps its source and provisional copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "first part");
  const entry = await editSessions.close(localPath);
  expect(entry?.recoveryPath).toBeTruthy();

  let appending = true;
  const writer = (async () => {
    while (appending) {
      await delay(40);
      if (appending) appendFileSync(localPath, ".");
    }
  })();

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();
  appending = false;
  await writer;

  expect(notice?.count).toBe(1);
  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("first part");
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
});

test("a stable source at reconcile refreshes the copy and stays on disk", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "first part");
  const entry = await editSessions.close(localPath);
  appendFileSync(localPath, " final part");

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  await relaunched.recoveredNotice();

  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("first part final part");
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
  expect(recoveredManifest().items[0]?.sourcePath).toBe(localPath);
});

test("Dismiss hides the notice and keeps the working source on disk", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const workingDir = dirname(localPath);
  writeFileSync(localPath, "first part");
  const entry = await editSessions.close(localPath);
  appendFileSync(localPath, " final part");

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  await relaunched.recoveredNotice();
  const started = Date.now();
  await relaunched.dismissRecovered([entry!.id]);
  const elapsed = Date.now() - started;

  expect(elapsed).toBeLessThan(500);
  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("first part final part");
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(workingDir)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
  expect(recoveredManifest().items[0]?.sourcePath).toBe(localPath);
  expect(await relaunched.recoveredNotice()).toBeNull();
});

test("Dismiss while a writer is still active keeps every copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "first part");
  const entry = await editSessions.close(localPath);

  let appending = true;
  const writer = (async () => {
    while (appending) {
      await delay(40);
      if (appending) appendFileSync(localPath, ".");
    }
  })();

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  await relaunched.dismissRecovered([entry!.id]);
  appending = false;
  await writer;

  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(true);
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(recoveredManifest().items[0]?.seen).toBe(true);
  expect(recoveredManifest().items[0]?.sourcePath).toBe(localPath);
});

test("a purged working source falls back to the provisional recovery copy", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "provisional content");
  const entry = await editSessions.close(localPath);
  expect(entry).not.toBeNull();
  rmSync(dirname(localPath), { recursive: true, force: true });

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(recoveredManifest().items[0]?.sourcePath).toBeUndefined();
  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("provisional content");
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(false);
});

test("reconcile and dismiss do not collide on the manifest", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "concurrent manifest");
  const entry = await editSessions.close(localPath);

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  await Promise.all([relaunched.recoveredNotice(), relaunched.dismissRecovered([entry!.id])]);

  const manifest = recoveredManifest();
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.id).toBe(entry!.id);
  expect(manifest.items[0]?.seen).toBe(true);
  expect(manifest.items[0]?.sourcePath).toBe(localPath);
  expect(readFileSync(entry!.recoveryPath, "utf8")).toBe("concurrent manifest");
});

test("the notice ignores catalog entries whose recovery file is gone", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  mkdirSync(serverDir, { recursive: true });
  const keptPath = join(serverDir, "2026-12-07T22-39-00-000Z-kept.txt");
  writeFileSync(keptPath, "kept");
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "missing",
          server: "server.example",
          remotePath: "/missing.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "missing.txt",
          recoveryPath: join(serverDir, "missing.txt"),
          seen: false,
        },
        {
          id: "kept",
          server: "server.example",
          remotePath: "/kept.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "kept.txt",
          recoveryPath: keptPath,
          seen: false,
        },
      ],
    }),
  );

  const notice = await editSessions.recoveredNotice();
  expect(notice?.count).toBe(1);
  expect(notice?.ids).toEqual(["kept"]);
  expect(recoveredManifest().items).toHaveLength(1);
});

test("manifest rejects directories, paths outside the recovery root, and foreign sources", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  const workingDir = join(userDataRoot, "Edit Sessions", "edit-1");
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(workingDir, { recursive: true });
  const goodPath = join(serverDir, "2026-12-07T22-39-00-000Z-good.txt");
  writeFileSync(goodPath, "provisional");
  const sourcePath = join(userDataRoot, "outside-source.txt");
  writeFileSync(sourcePath, "outside");
  symlinkSync(sourcePath, `${goodPath}.source`);
  const outsidePath = join(userDataRoot, "outside.txt");
  writeFileSync(outsidePath, "outside recovery");
  const directoryPath = join(serverDir, "directory.txt");
  mkdirSync(directoryPath);
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "good",
          server: "server.example",
          remotePath: "/good.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "good.txt",
          recoveryPath: goodPath,
          seen: false,
          sourcePath,
        },
        {
          id: "outside",
          server: "server.example",
          remotePath: "/outside.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "outside.txt",
          recoveryPath: outsidePath,
          seen: false,
        },
        {
          id: "directory",
          server: "server.example",
          remotePath: "/directory.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "directory.txt",
          recoveryPath: directoryPath,
          seen: false,
        },
      ],
    }),
  );

  const notice = await editSessions.recoveredNotice();

  expect(notice?.ids).toEqual(["good"]);
  const manifest = recoveredManifest();
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.sourcePath).toBeUndefined();
  expect(readFileSync(goodPath, "utf8")).toBe("provisional");
  expect(existsSync(`${goodPath}.source`)).toBe(false);
  expect(readFileSync(sourcePath, "utf8")).toBe("outside");
  expect(readFileSync(outsidePath, "utf8")).toBe("outside recovery");
  expect(existsSync(directoryPath)).toBe(true);
});

test("a 200-byte recovery name reconciles through a short temporary", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  const workingDir = join(userDataRoot, "Edit Sessions", "edit-200");
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(workingDir, { recursive: true });
  const source = join(workingDir, "notes.txt");
  writeFileSync(source, "final content");
  const fileName = `2026-12-07T22-39-00-000Z-${"a".repeat(196)}.txt`;
  const recoveryPath = join(serverDir, fileName);
  writeFileSync(recoveryPath, "old content");
  symlinkSync(workingDir, `${recoveryPath}.source`, "dir");
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "long-name",
          server: "server.example",
          remotePath: "/notes.txt",
          recoveredAt: new Date().toISOString(),
          fileName,
          recoveryPath,
          seen: false,
          sourcePath: source,
        },
      ],
    }),
  );

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(recoveryPath, "utf8")).toBe("final content");
  expect(existsSync(source)).toBe(true);
  expect(readdirSync(serverDir).some((name) => name.startsWith(".reconcile-"))).toBe(false);
});

test("symlinked parents cannot reach outside the recovery or working roots", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const workingRoot = join(userDataRoot, "Edit Sessions");
  mkdirSync(folder, { recursive: true });
  mkdirSync(workingRoot, { recursive: true });

  const outsideRecovery = join(userDataRoot, "outside-recovery");
  mkdirSync(outsideRecovery, { recursive: true });
  const outsideCopy = join(outsideRecovery, "outside.txt");
  writeFileSync(outsideCopy, "outside copy");
  symlinkSync(outsideRecovery, join(folder, "server.example"), "dir");

  const outsideWork = join(userDataRoot, "outside-work");
  mkdirSync(outsideWork, { recursive: true });
  const outsideSource = join(outsideWork, "notes.txt");
  writeFileSync(outsideSource, "outside source");
  symlinkSync(outsideWork, join(workingRoot, "edit-1"), "dir");

  const goodDir = join(folder, "good");
  mkdirSync(goodDir, { recursive: true });
  const goodPath = join(goodDir, "2026-12-07T22-39-00-000Z-good.txt");
  writeFileSync(goodPath, "provisional");
  const linkPath = `${goodPath}.source`;
  symlinkSync(join(workingRoot, "edit-1"), linkPath, "dir");

  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "outside-recovery",
          server: "server.example",
          remotePath: "/outside.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "outside.txt",
          recoveryPath: join(folder, "server.example", "outside.txt"),
          seen: false,
        },
        {
          id: "outside-source",
          server: "good",
          remotePath: "/notes.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "good.txt",
          recoveryPath: goodPath,
          seen: false,
          sourcePath: join(workingRoot, "edit-1", "notes.txt"),
        },
      ],
    }),
  );

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();
  const manifest = recoveredManifest();

  expect(notice?.ids).toEqual(["outside-source"]);
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.sourcePath).toBeUndefined();
  expect(readFileSync(outsideSource, "utf8")).toBe("outside source");
  expect(readFileSync(outsideCopy, "utf8")).toBe("outside copy");
  expect(readFileSync(goodPath, "utf8")).toBe("provisional");
  expect(existsSync(linkPath)).toBe(false);
});

test("an orphaned Edit Sessions folder is adopted from its session metadata", async () => {
  const orphanDir = join(userDataRoot, "Edit Sessions", "orphan");
  const emptyDir = join(userDataRoot, "Edit Sessions", "empty");
  mkdirSync(orphanDir, { recursive: true });
  mkdirSync(emptyDir, { recursive: true });
  const orphanFile = join(orphanDir, "notes.txt");
  writeFileSync(orphanFile, "orphan content");
  writeFileSync(
    join(orphanDir, ".crane-session.json"),
    JSON.stringify({
      host: "db.example",
      remotePath: "/srv/notes.txt",
      fileName: "notes.txt",
    }),
  );

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();
  const item = recoveredManifest().items[0];

  expect(notice?.count).toBe(1);
  expect(item?.server).toBe("db.example");
  expect(item?.remotePath).toBe("/srv/notes.txt");
  expect(readFileSync(item!.recoveryPath, "utf8")).toBe("orphan content");
  expect(existsSync(orphanFile)).toBe(true);
  expect(existsSync(emptyDir)).toBe(false);
});

test("adoption ignores editor backups and removes folders with only metadata", async () => {
  const liveDir = join(userDataRoot, "Edit Sessions", "live");
  const goneDir = join(userDataRoot, "Edit Sessions", "gone");
  mkdirSync(liveDir, { recursive: true });
  mkdirSync(goneDir, { recursive: true });
  writeFileSync(join(liveDir, "notes.txt"), "document");
  writeFileSync(join(liveDir, "notes.txt~"), "editor backup");
  writeFileSync(
    join(liveDir, ".crane-session.json"),
    JSON.stringify({
      host: "db.example",
      remotePath: "/srv/notes.txt",
      fileName: "notes.txt",
    }),
  );
  writeFileSync(
    join(goneDir, ".crane-session.json"),
    JSON.stringify({
      host: "db.example",
      remotePath: "/srv/gone.txt",
      fileName: "gone.txt",
    }),
  );

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();
  const manifest = recoveredManifest();

  expect(notice?.count).toBe(1);
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.fileName).toMatch(/notes\.txt$/);
  expect(readFileSync(manifest.items[0]!.recoveryPath, "utf8")).toBe("document");
  expect(existsSync(join(liveDir, "notes.txt~"))).toBe(true);
  expect(existsSync(goneDir)).toBe(false);
});

test("a missing recovery copy removes only the file its entry owns", async () => {
  const folder = join(userDataRoot, "Recovered Edits", "server.example");
  const workingDir = join(userDataRoot, "Edit Sessions", "shared");
  mkdirSync(folder, { recursive: true });
  mkdirSync(workingDir, { recursive: true });
  const firstSource = join(workingDir, "first.txt");
  const secondSource = join(workingDir, "second.txt");
  writeFileSync(firstSource, "first draft");
  writeFileSync(secondSource, "newer sibling");
  const firstRecovery = join(folder, "2026-12-07T22-39-00-000Z-first.txt");
  const secondRecovery = join(folder, "2026-12-07T22-39-01-000Z-second.txt");
  writeFileSync(firstRecovery, "first draft");
  writeFileSync(secondRecovery, "old sibling");
  rmSync(firstRecovery);
  symlinkSync(workingDir, `${firstRecovery}.source`, "dir");
  symlinkSync(workingDir, `${secondRecovery}.source`, "dir");
  writeFileSync(
    join(userDataRoot, "Recovered Edits", "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "first",
          server: "server.example",
          remotePath: "/first.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "first.txt",
          recoveryPath: firstRecovery,
          seen: false,
          sourcePath: firstSource,
        },
        {
          id: "second",
          server: "server.example",
          remotePath: "/second.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "second.txt",
          recoveryPath: secondRecovery,
          seen: false,
          sourcePath: secondSource,
        },
      ],
    }),
  );

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );
  const notice = await relaunched.recoveredNotice();

  expect(notice?.ids).toEqual(["second"]);
  expect(existsSync(firstSource)).toBe(false);
  expect(readFileSync(secondSource, "utf8")).toBe("newer sibling");
  expect(readFileSync(secondRecovery, "utf8")).toBe("newer sibling");
  expect(existsSync(`${firstRecovery}.source`)).toBe(false);
  expect(existsSync(`${secondRecovery}.source`)).toBe(true);
});

test("a deleted recovery copy removes its owned file and link", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const workingDir = dirname(localPath);
  writeFileSync(localPath, "deleted by the user");
  const entry = await editSessions.close(localPath);
  rmSync(entry!.recoveryPath);

  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 200, stableQuietMs: 120 },
  );

  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(existsSync(localPath)).toBe(false);
  expect(existsSync(workingDir)).toBe(false);
  expect(existsSync(`${entry!.recoveryPath}.source`)).toBe(false);
  expect(recoveredManifest().items).toHaveLength(0);
});

test("a corrupt manifest is rebuilt from recovery files still on disk", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "2026-12-07T22-39-00-000Z-orphan.txt"), "orphan");
  writeFileSync(join(folder, "manifest.json"), "{not json");

  const notice = await editSessions.recoveredNotice();
  expect(notice?.count).toBe(1);
  expect(readdirSync(folder).some((name) => name.startsWith("manifest.corrupt-"))).toBe(true);
  const manifest = recoveredManifest();
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]?.remotePath).toBe("orphan.txt");
  expect(readFileSync(manifest.items[0]!.recoveryPath, "utf8")).toBe("orphan");
});

test("a missing manifest is rebuilt without hiding recovery files", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(join(serverDir, "2026-12-07T22-39-00-000Z-lost.txt"), "lost");

  const notice = await editSessions.recoveredNotice();
  expect(notice?.count).toBe(1);
  expect(recoveredManifest().items).toHaveLength(1);
});

test("a valid manifest gains an unlisted recovery file instead of hiding it", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  const serverDir = join(folder, "server.example");
  mkdirSync(serverDir, { recursive: true });
  const keptPath = join(serverDir, "2026-12-07T22-39-00-000Z-kept.txt");
  writeFileSync(keptPath, "kept");
  writeFileSync(join(serverDir, "2026-12-07T22-39-01-000Z-extra.txt"), "extra");
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      version: 1,
      items: [
        {
          id: "kept",
          server: "server.example",
          remotePath: "/kept.txt",
          recoveredAt: new Date().toISOString(),
          fileName: "kept.txt",
          recoveryPath: keptPath,
          seen: false,
        },
      ],
    }),
  );

  const notice = await editSessions.recoveredNotice();
  expect(notice?.count).toBe(2);
  expect(recoveredManifest().items).toHaveLength(2);
});

test("a corrupt manifest is kept before a new one is written", async () => {
  const folder = join(userDataRoot, "Recovered Edits");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "manifest.json"), "{not json");

  expect(await editSessions.recoveredNotice()).toBeNull();
  const backup = readdirSync(folder).find((name) => name.startsWith("manifest.corrupt-"));
  expect(backup).toBeTruthy();
  expect(readFileSync(join(folder, backup!), "utf8")).toBe("{not json");

  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "after corrupt");
  await editSessions.close(localPath);

  expect(recoveredManifest().items).toHaveLength(1);
  expect(readdirSync(folder).filter((name) => name.startsWith("manifest.corrupt-"))).toHaveLength(1);
});

test("dot host names stay inside the recovery folder", async () => {
  for (const host of [".", ".."]) {
    editSessions = new EditSessions({ host: () => host } as unknown as SessionManager, (event) => events.push(event), {
      saveDebounceMs: 250,
      pollIntervalMs: 20,
      uploadTimeoutMs: 300,
      stableTimeoutMs: 200,
      stableQuietMs: 120,
    });
    const localPath = await editSessions.open("s1", REMOTE);
    writeFileSync(localPath, `host ${host}`);
    await editSessions.close(localPath);
  }

  const folder = join(userDataRoot, "Recovered Edits", "_");
  expect(readdirSync(folder).filter((name) => !name.endsWith(".source"))).toHaveLength(2);
});

test("long colliding recovery names keep the extension within a path component", async () => {
  const name = `${"a".repeat(240)}.txt`;
  const firstRemote = `/remote/a/${name}`;
  const secondRemote = `/remote/b/${name}`;
  endpoint.files.set(firstRemote, Buffer.from("first"));
  endpoint.files.set(secondRemote, Buffer.from("second"));
  const first = await editSessions.open("s1", firstRemote);
  const second = await editSessions.open("s1", secondRemote);
  writeFileSync(first, "long first");
  writeFileSync(second, "long second");

  await editSessions.closeAll();

  const files = recoveredFiles();
  expect(files).toHaveLength(2);
  for (const file of files) {
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(255);
    expect(file.endsWith(".txt")).toBe(true);
  }
  expect(files.map((file) => readFileSync(join(recoveredFolder(), file), "utf8")).sort()).toEqual([
    "long first",
    "long second",
  ]);
});

test("a launch reconcile skips a session that open is still downloading", async () => {
  let stream: Readable | null = null;
  endpoint.createReadStream = async () => {
    stream = new Readable({ read: () => undefined });
    return stream;
  };

  const opening = editSessions.open("s1", REMOTE);
  await waitFor(() => workingEntries().length === 1);
  const notice = await editSessions.recoveredNotice();

  expect(notice).toBeNull();
  stream!.push("original");
  stream!.push(null);
  const localPath = await opening;
  expect(existsSync(localPath)).toBe(true);
  expect(existsSync(dirname(localPath))).toBe(true);
});

test("a stalled download is not adopted and leaves no folder on failure", async () => {
  let stream: Readable | null = null;
  endpoint.createReadStream = async () => {
    stream = new Readable({ read: () => undefined });
    return stream;
  };

  const opening = editSessions.open("s1", REMOTE);
  await waitFor(() => workingEntries().length === 1);
  const notice = await editSessions.recoveredNotice();

  expect(notice).toBeNull();
  expect(workingEntries()).toHaveLength(1);
  stream!.destroy(new Error("Download stalled"));
  await expect(opening).rejects.toThrow("Download stalled");
  expect(workingEntries()).toEqual([]);
});

test("ten retained files reconcile in one stability window", async () => {
  const sessionsDir = join(userDataRoot, "Edit Sessions");
  for (let index = 0; index < 10; index += 1) {
    const dir = join(sessionsDir, `retained-${index}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "notes.txt"), `content ${index}`);
    writeFileSync(
      join(dir, ".crane-session.json"),
      JSON.stringify({ host: "server.example", remotePath: `/retained/${index}.txt`, fileName: "notes.txt" }),
    );
  }
  const relaunched = new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    { saveDebounceMs: 250, pollIntervalMs: 20, uploadTimeoutMs: 300, stableTimeoutMs: 400, stableQuietMs: 120 },
  );
  const started = Date.now();
  const notice = await relaunched.recoveredNotice();
  const elapsed = Date.now() - started;

  expect(notice?.count).toBe(10);
  expect(recoveredManifest().items).toHaveLength(10);
  expect(elapsed).toBeLessThan(2_000);
});

test("closeAll removes every untouched session's temp directory", async () => {
  const first = await editSessions.open("s1", REMOTE);
  endpoint.files.set("/remote/other.txt", Buffer.from("other"));
  const second = await editSessions.open("s2", "/remote/other.txt");

  await editSessions.closeAll();

  expect(existsSync(dirname(first))).toBe(false);
  expect(existsSync(dirname(second))).toBe(false);
});

test("a missing remote file leaves no local working directory or endpoint", async () => {
  const before = workingEntries();
  await expect(editSessions.open("s1", "/remote/missing.txt")).rejects.toThrow("Remote file not found");
  expect(workingEntries()).toEqual(before);
  expect(endpoint.disposed).toBe(true);
});

test("a failed download leaves no local working directory or endpoint", async () => {
  const before = workingEntries();
  endpoint.createReadStream = async () =>
    Readable.from(
      (async function* () {
        yield Buffer.from("partial");
        throw new Error("Download interrupted");
      })(),
    );
  await expect(editSessions.open("s1", REMOTE)).rejects.toThrow("Download interrupted");
  expect(workingEntries()).toEqual(before);
  expect(endpoint.disposed).toBe(true);
});

test("saving an edit preserves an unrelated .crane-part file", async () => {
  const foreignPart = `${REMOTE}${PART_SUFFIX}`;
  endpoint.parts.set(foreignPart, Buffer.from("unrelated content"));
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "saved edit");
  await waitFor(() => events.some((event) => event.kind === "uploaded"));

  expect(endpoint.files.get(REMOTE)?.toString()).toBe("saved edit");
  expect(endpoint.parts.get(foreignPart)?.toString()).toBe("unrelated content");
});
