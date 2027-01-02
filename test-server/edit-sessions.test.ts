import * as transferEndpoint from "../src/main/services/transfer/transfer-endpoint";
import type { EditEvent, EditSessions as EditSessionsClass } from "../src/main/services/edit-sessions";
import {
  type EndpointStat,
  type TransferEndpoint,
  type TransferWriteStream,
} from "../src/main/services/transfer/transfer-endpoint";
import { PassThrough, Readable, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { PART_SUFFIX } from "../src/shared/transfer/transfer.constants";
import type { RecoveredEditsNotice } from "../src/shared/edit/edit.types";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { runCleanup } from "../src/main/services/cleanup";
import { tmpdir } from "node:os";

const REMOTE = "/remote/notes.txt";
const tempRoot = mkdtempSync(join(tmpdir(), "crane-edits-"));
let userDataRoot = "";

class FakeEndpoint implements TransferEndpoint {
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

interface TestBaseline {
  size: number;
  mtimeNs: string;
  hash: string;
}

interface TestEntry {
  id: string;
  folder: string;
  fileName: string;
  host: string;
  remotePath: string;
  baseline: TestBaseline | null;
  kept: boolean;
  seen: boolean;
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
  // Bun keeps the export names of the first stand-in in a process, and update-download.test.ts needs this one.
  dialog: {},
  shell: {
    openPath: async (localPath: string) => {
      if (localPath.startsWith(userDataRoot)) onOpen?.(localPath);
      return "";
    },
  },
}));
// Bun's mock.restore() does not undo mock.module, and test files share one process,
// so keep the real exports and hand out the fake endpoint only while this file runs.
const realTransferEndpoint = { ...transferEndpoint };
let fakeEndpoints = true;
mock.module("../src/main/services/transfer/transfer-endpoint", () => ({
  ...realTransferEndpoint,
  makeEndpoint: (...args: Parameters<typeof realTransferEndpoint.makeEndpoint>) =>
    fakeEndpoints && args[1].kind !== "local" ? endpoint : realTransferEndpoint.makeEndpoint(...args),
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

function editedRoot(): string {
  return join(userDataRoot, "Edited Files");
}

function cleanupRoot(): string {
  return join(userDataRoot, "Edit Cleanup");
}

function manifestPath(): string {
  return join(userDataRoot, "edit-sessions.json");
}

function manifest(): { version: number; items: TestEntry[] } {
  try {
    return JSON.parse(readFileSync(manifestPath(), "utf8"));
  } catch {
    return { version: 1, items: [] };
  }
}

function writeManifest(items: unknown[]): void {
  writeFileSync(manifestPath(), JSON.stringify({ version: 1, items }));
}

function serverFolders(server = "server.example"): string[] {
  try {
    return readdirSync(join(editedRoot(), server));
  } catch {
    return [];
  }
}

function folderPath(folder: string): string {
  return join(editedRoot(), ...folder.split("/"));
}

function filesIn(folder: string): string[] {
  return readdirSync(folder).filter((name) => name !== ".DS_Store");
}

function documentIn(folder: string): string {
  const files = filesIn(folder);
  expect(files).toHaveLength(1);
  return join(folder, files[0]!);
}

function singleFolder(server = "server.example"): string {
  const folders = serverFolders(server);
  expect(folders).toHaveLength(1);
  return join(editedRoot(), server, folders[0]!);
}

function baselineOf(path: string): TestBaseline {
  const stat = statSync(path, { bigint: true });
  return {
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
    hash: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

function makeEditedFolder(server: string, name: string, fileName: string, content: string): string {
  const folder = join(editedRoot(), server, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, fileName), content);
  return folder;
}

function relaunch(options: ConstructorParameters<typeof EditSessions>[2] = {}): EditSessionsClass {
  return new EditSessions(
    { host: () => "server.example" } as unknown as SessionManager,
    (event) => events.push(event),
    options,
    (notice) => notices.push(notice),
  );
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
  fakeEndpoints = false;
  mock.restore();
});

test("uploads saves made immediately as the external editor opens", async () => {
  const count = 50;
  onOpen = (localPath) => writeFileSync(localPath, "immediate edit");
  // The usual upload timeout: 50 uploads at once can outlast the short one on a busy disk.
  editSessions = relaunch({ saveDebounceMs: 250, pollIntervalMs: 20 });

  for (let i = 0; i < count; i++) {
    // A file each: with one between them, a later open could download an earlier
    // edit, and then saving the same text again would be no change to upload.
    endpoint.files.set(`/notes-${i}.txt`, Buffer.from("original"));
    await editSessions.open(`s${i}`, `/notes-${i}.txt`);
  }

  await waitFor(() => events.length === count);
  expect(endpoint.uploads.map((data) => data.toString())).toEqual(Array<string>(count).fill("immediate edit"));
  expect(events).toHaveLength(count);
  expect(events.every((event) => event.kind === "uploaded")).toBe(true);
});

test.if(process.platform === "win32")("a remote name Windows cannot store opens inside its own folder", async () => {
  for (const [name, local] of [
    ["..\\..\\..\\evil.txt", ".._.._.._evil.txt"],
    ["notes: draft?.txt", "notes_ draft_.txt"],
  ]) {
    const remote = `/srv/${name}`;
    endpoint.files.set(remote, Buffer.from("original"));
    onOpen = (path) => writeFileSync(path, `edited ${name}`);
    const path = await editSessions.open(name, remote);
    expect(basename(path)).toBe(local);
    expect(dirname(dirname(path))).toBe(join(editedRoot(), "server.example"));
    await waitFor(() => endpoint.files.get(remote)!.toString() === `edited ${name}`);
  }
  expect(readdirSync(userDataRoot).filter((name) => name.includes("evil"))).toEqual([]);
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

test("open creates one session folder with the document and a baseline", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = singleFolder();

  expect(localPath).toBe(join(folder, "notes.txt"));
  expect(filesIn(folder)).toEqual(["notes.txt"]);
  const item = manifest().items[0]!;
  expect(item.folder).toMatch(/^server\.example\/notes\.txt \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}$/);
  expect(item.fileName).toBe("notes.txt");
  expect(item.host).toBe("server.example");
  expect(item.remotePath).toBe(REMOTE);
  expect(item.kept).toBe(false);
  expect(item.seen).toBe(false);
  expect(item.baseline?.size).toBe(Buffer.byteLength("original"));
  expect(existsSync(manifestPath())).toBe(true);
  expect(existsSync(join(editedRoot(), "edit-sessions.json"))).toBe(false);
  expect(await editSessions.recoveredNotice()).toBeNull();
});

test("the manifest entry exists before the download finishes", async () => {
  let stream: Readable | null = null;
  endpoint.createReadStream = async () => {
    stream = new Readable({ read: () => undefined });
    return stream;
  };

  const opening = editSessions.open("s1", REMOTE);
  await waitFor(() => manifest().items.length === 1 && serverFolders().length === 1);
  const item = manifest().items[0]!;
  expect(item.baseline).toBeNull();
  expect(filesIn(folderPath(item.folder))).toEqual([]);
  expect(readdirSync(cleanupRoot()).filter((name) => name.endsWith(".download"))).toHaveLength(1);

  stream!.destroy(new Error("Download stalled"));
  await expect(opening).rejects.toThrow("Download stalled");
  expect(manifest().items).toHaveLength(0);
  expect(serverFolders()).toHaveLength(0);
  expect(readdirSync(cleanupRoot()).filter((name) => name.endsWith(".download"))).toHaveLength(0);
});

test("a committed upload advances the baseline and the next launch removes the unchanged folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  writeFileSync(localPath, "uploaded save");
  await waitFor(() => events.some((event) => event.kind === "uploaded"));

  expect(manifest().items[0]!.baseline?.size).toBe(Buffer.byteLength("uploaded save"));
  await editSessions.close(localPath);

  const relaunched = relaunch();
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(existsSync(folder)).toBe(false);
  expect(manifest().items).toHaveLength(0);
});

test("a same-size edit with a copied mtime is kept because the hash differs", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);
  const item = manifest().items[0]!;
  writeFileSync(localPath, "MODIFIED");
  const stat = statSync(localPath, { bigint: true });
  item.baseline!.size = Number(stat.size);
  item.baseline!.mtimeNs = stat.mtimeNs.toString();
  writeManifest([item]);

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("MODIFIED");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("an untouched session is kept at close and removed at the next launch", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  const kept = await editSessions.closeAll();

  expect(kept).toEqual([]);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("original");

  const relaunched = relaunch();
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(existsSync(folder)).toBe(false);
});

test("a save during an upload clears the baseline and is kept at the next launch", async () => {
  const options = { saveDebounceMs: 20, pollIntervalMs: 20, uploadTimeoutMs: 60_000 };
  editSessions = relaunch(options);
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  endpoint.onUpload = () => writeFileSync(localPath, "changed mid upload");

  writeFileSync(localPath, "uploaded save");
  await waitFor(() => endpoint.writeStarts === 1);
  // Slow any later save so only the first committed upload is observed.
  options.saveDebounceMs = 60_000;
  await waitFor(() => events.some((event) => event.kind === "uploaded"));
  editSessions.beginShutdown();

  expect(manifest().items[0]!.baseline).toBeNull();
  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("changed mid upload");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a local restore after a committed upload keeps the cleared baseline", async () => {
  const matched = new Date("2026-01-02T03:04:05.000Z");
  let swapped = false;
  editSessions = relaunch({
    saveDebounceMs: 20,
    pollIntervalMs: 20,
    uploadTimeoutMs: 60_000,
    beforeUploadRead: (localPath) => {
      if (swapped) return;
      swapped = true;
      writeFileSync(localPath, "NEW");
      utimesSync(localPath, matched, matched);
    },
  });
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  writeFileSync(localPath, "OLD");
  utimesSync(localPath, matched, matched);
  endpoint.onUpload = () => {
    writeFileSync(localPath, "OLD");
    utimesSync(localPath, matched, matched);
  };

  await waitFor(() => events.some((event) => event.kind === "uploaded"));
  editSessions.beginShutdown();

  expect(endpoint.files.get(REMOTE)?.toString()).toBe("NEW");
  expect(manifest().items[0]!.baseline).toBeNull();
  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();
  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("OLD");
});

test("a write during the quarantine re-check keeps the folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);

  const relaunched = relaunch({
    afterQuarantineHash: (documentPath) => appendFileSync(documentPath, " late write"),
  });
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("original late write");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("the quarantine re-check refuses a sticky-kept entry", async () => {
  const entry: TestEntry = {
    id: randomUUID(),
    folder: "server.example/notes.txt 2026-12-08 10.00.00",
    fileName: "notes.txt",
    host: "server.example",
    remotePath: REMOTE,
    baseline: { size: 8, mtimeNs: "0", hash: "0".repeat(64) },
    kept: true,
    seen: false,
  };
  const recheck = (
    editSessions as unknown as {
      recheckQuarantine: (quarantine: string, entry: TestEntry) => Promise<unknown>;
    }
  ).recheckQuarantine.bind(editSessions);

  expect(await recheck(join(userDataRoot, "unused"), entry)).toBeNull();
});

test("a file that appears during cleanup restores the folder and keeps the entry", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);

  const relaunched = relaunch({
    afterQuarantineHash: (documentPath) => writeFileSync(join(dirname(documentPath), "notes.txt~"), "new file"),
  });
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(filesIn(folder)).toEqual(["notes.txt~"]);
  expect(manifest().items[0]!.kept).toBe(true);
});

// Windows refuses to replace the document while the check holds it open.
test.skipIf(process.platform === "win32")(
  "a document replaced at the final check restores the folder with the new bytes",
  async () => {
    const localPath = await editSessions.open("s1", REMOTE);
    const folder = dirname(localPath);
    await editSessions.close(localPath);
    const replacement = join(userDataRoot, "replacement.txt");
    writeFileSync(replacement, "replaced bytes");

    const relaunched = relaunch({
      afterQuarantineHash: (documentPath) => renameSync(replacement, documentPath),
    });
    const notice = await relaunched.recoveredNotice();

    expect(notice?.count).toBe(1);
    expect(existsSync(folder)).toBe(true);
    expect(readFileSync(localPath, "utf8")).toBe("replaced bytes");
    expect(manifest().items[0]!.kept).toBe(true);
  },
);

test("a document swapped before the final identity check restores the folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);
  const replacement = join(userDataRoot, "replacement.txt");
  writeFileSync(replacement, "replaced bytes");

  const relaunched = relaunch({
    beforeQuarantineDelete: (documentPath) => renameSync(replacement, documentPath),
  });
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("replaced bytes");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a leftover .download file is removed and not surfaced", async () => {
  mkdirSync(cleanupRoot(), { recursive: true });
  writeFileSync(join(cleanupRoot(), `${randomUUID()}.download`), "partial");

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(readdirSync(cleanupRoot()).filter((name) => name.endsWith(".download"))).toHaveLength(0);
});

test("an unrelated .download file in Edit Cleanup is left alone", async () => {
  mkdirSync(cleanupRoot(), { recursive: true });
  writeFileSync(join(cleanupRoot(), "report.download"), "user data");

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(readFileSync(join(cleanupRoot(), "report.download"), "utf8")).toBe("user data");
});

test("a symlinked Edit Cleanup root is left alone", async () => {
  const outside = mkdtempSync(join(tempRoot, "outside-"));
  const leftover = join(outside, `${randomUUID()}.download`);
  writeFileSync(leftover, "outside");
  const personal = join(outside, "Personal");
  mkdirSync(personal);
  writeFileSync(join(personal, "notes.txt"), "personal");
  symlinkSync(outside, cleanupRoot(), "junction");

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(readFileSync(leftover, "utf8")).toBe("outside");
  expect(readFileSync(join(personal, "notes.txt"), "utf8")).toBe("personal");
  expect(serverFolders("Unknown server")).toHaveLength(0);
});

test("a non-UUID directory in Edit Cleanup is left in place", async () => {
  mkdirSync(cleanupRoot(), { recursive: true });
  const personal = join(cleanupRoot(), "Personal");
  mkdirSync(personal);
  writeFileSync(join(personal, "notes.txt"), "personal");

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(readFileSync(join(personal, "notes.txt"), "utf8")).toBe("personal");
  expect(serverFolders("Unknown server")).toHaveLength(0);
});

test("a pending save at Close keeps the edited file in place", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);

  writeFileSync(localPath, "pending change");
  await delay(60);
  const entry = await editSessions.close(localPath);

  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("pending change");
  expect(filesIn(folder)).toEqual(["notes.txt"]);
  expect(entry?.kept).toBe(true);
  expect(manifest().items[0]!.kept).toBe(true);
  expect((await editSessions.recoveredNotice())?.folder).toBe(editedRoot());
});

test("a per-session disconnect keeps the edit and publishes a notice", async () => {
  const localPath = await editSessions.open("s1", REMOTE);

  writeFileSync(localPath, "change before disconnect");
  await delay(60);
  await editSessions.closeSession("s1");

  expect(endpoint.uploads).toEqual([]);
  expect(readFileSync(localPath, "utf8")).toBe("change before disconnect");
  expect(notices.at(-1)?.count).toBe(1);
  expect(notices.at(-1)?.folder).toBe(editedRoot());
});

test("an in-flight upload aborted at Close never commits and keeps the folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  endpoint.stallNextWrite = true;

  writeFileSync(localPath, "stalled content");
  await waitFor(() => endpoint.writeStarts === 1);
  await editSessions.close(localPath);

  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.setMetaCalls).toBe(0);
  expect(endpoint.renameCalls).toBe(0);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(readFileSync(localPath, "utf8")).toBe("stalled content");
  expect(filesIn(folder)).toEqual(["notes.txt"]);
  expect(manifest().items[0]!.kept).toBe(true);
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
  expect(readFileSync(localPath, "utf8")).toBe("commit guard");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("an abort after the rename was issued keeps the folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.renameDelayMs = 200;

  writeFileSync(localPath, "commit race");
  await waitFor(() => endpoint.renameCalls === 1);
  await editSessions.close(localPath);

  expect(endpoint.renameCalls).toBe(1);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("commit race");
  expect(readFileSync(localPath, "utf8")).toBe("commit race");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a save the poll has not seen yet is kept at Close", async () => {
  const localPath = await editSessions.open("s1", REMOTE);

  writeFileSync(localPath, "unseen save");
  await editSessions.close(localPath);

  expect(readFileSync(localPath, "utf8")).toBe("unseen save");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("Close does not wait for a paused writer and never copies the file", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  writeFileSync(localPath, "first part");

  const writing = (async () => {
    await delay(150);
    writeFileSync(localPath, "first part second part");
  })();
  const started = Date.now();
  const entry = await editSessions.close(localPath);
  const elapsed = Date.now() - started;
  await writing;

  expect(elapsed).toBeLessThan(600);
  expect(entry?.kept).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("first part second part");
  expect(filesIn(folder)).toEqual(["notes.txt"]);
});

test("a save made just before shutdown never starts an upload and returns within the bound", async () => {
  editSessions = relaunch({ saveDebounceMs: 60_000, pollIntervalMs: 60_000, uploadTimeoutMs: 60_000 });
  const localPath = await editSessions.open("s1", REMOTE);
  endpoint.stallNextWrite = true;

  writeFileSync(localPath, "save before shutdown");
  const started = Date.now();
  const kept = await editSessions.closeAll();
  const elapsed = Date.now() - started;

  expect(elapsed).toBeLessThan(3_000);
  expect(endpoint.writeStarts).toBe(0);
  expect(endpoint.uploads).toEqual([]);
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("original");
  expect(kept).toHaveLength(1);
  expect(readFileSync(localPath, "utf8")).toBe("save before shutdown");
  expect(filesIn(dirname(localPath))).toEqual(["notes.txt"]);
});

test("concurrent disconnect and shutdown keep exactly one entry", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "single recovery");

  const [sessionEntries, allEntries] = await Promise.all([editSessions.closeSession("s1"), editSessions.closeAll()]);

  expect(new Set([...sessionEntries, ...allEntries].map((entry) => entry.id)).size).toBe(1);
  expect(manifest().items).toHaveLength(1);
  expect(readFileSync(localPath, "utf8")).toBe("single recovery");
  expect(existsSync(dirname(localPath))).toBe(true);
  expect(endpoint.disposed).toBe(true);
});

test("concurrent shutdown and disconnect keep exactly one entry", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "single recovery reversed");

  const [allEntries, sessionEntries] = await Promise.all([editSessions.closeAll(), editSessions.closeSession("s1")]);

  expect(new Set([...allEntries, ...sessionEntries].map((entry) => entry.id)).size).toBe(1);
  expect(manifest().items).toHaveLength(1);
  expect(readFileSync(localPath, "utf8")).toBe("single recovery reversed");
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
  expect(readFileSync(localPath, "utf8")).toBe("running upload");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("shutdown during transfer cleanup never starts a pending upload and keeps the folder", async () => {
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
  expect(readFileSync(localPath, "utf8")).toBe("save during shutdown");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("endShutdown lets a reopened window upload again", async () => {
  editSessions.beginShutdown();
  editSessions.endShutdown();

  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "after reopen");
  await waitFor(() => events.some((event) => event.kind === "uploaded"));
  expect(endpoint.files.get(REMOTE)?.toString()).toBe("after reopen");
});

test("same-named edits get distinct folders and entries", async () => {
  endpoint.files.set("/remote/a/config.yml", Buffer.from("a"));
  endpoint.files.set("/remote/b/config.yml", Buffer.from("b"));
  const first = await editSessions.open("s1", "/remote/a/config.yml");
  const second = await editSessions.open("s1", "/remote/b/config.yml");
  writeFileSync(first, "first copy");
  writeFileSync(second, "second copy");

  await editSessions.closeAll();

  const folders = serverFolders();
  expect(folders).toHaveLength(2);
  expect(folders.map((name) => readFileSync(documentIn(join(editedRoot(), "server.example", name)), "utf8")).sort()).toEqual([
    "first copy",
    "second copy",
  ]);
  expect(new Set(manifest().items.map((item) => item.folder)).size).toBe(2);
});

test("concurrent same-name and case-variant opens get distinct folders", async () => {
  endpoint.files.set("/remote/Notes.txt", Buffer.from("upper original"));

  const paths = await Promise.all([
    editSessions.open("s1", REMOTE),
    editSessions.open("s2", REMOTE),
    editSessions.open("s3", "/remote/Notes.txt"),
    editSessions.open("s4", "/remote/Notes.txt"),
  ]);

  expect(new Set(paths.map((localPath) => dirname(localPath))).size).toBe(4);
  expect(serverFolders()).toHaveLength(4);
  expect(manifest().items).toHaveLength(4);
});

test("closeAll awaits a recovery already started by Disconnect", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "disconnect race");

  const disconnecting = editSessions.closeSession("s1");
  await delay(20);
  const allEntries = await editSessions.closeAll();
  const sessionEntries = await disconnecting;

  expect(new Set([...allEntries, ...sessionEntries].map((entry) => entry.id)).size).toBe(1);
  expect(manifest().items).toHaveLength(1);
  expect(existsSync(localPath)).toBe(true);
});

test("Dismiss marks entries seen, returns immediately and keeps every file", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  writeFileSync(localPath, "dismissed edit");
  const entry = await editSessions.close(localPath);

  const relaunched = relaunch();
  expect((await relaunched.recoveredNotice())?.count).toBe(1);
  const started = Date.now();
  await relaunched.dismissRecovered([entry!.id]);
  const elapsed = Date.now() - started;

  expect(elapsed).toBeLessThan(500);
  expect(readFileSync(localPath, "utf8")).toBe("dismissed edit");
  expect(filesIn(folder)).toEqual(["notes.txt"]);
  expect(manifest().items[0]!.seen).toBe(true);
  expect(manifest().items[0]!.kept).toBe(true);
  expect(await relaunched.recoveredNotice()).toBeNull();
});

test("Dismiss while a writer is still active keeps the folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "first part");
  const entry = await editSessions.close(localPath);

  let appending = true;
  const writer = (async () => {
    while (appending) {
      await delay(40);
      if (appending) writeFileSync(localPath, `first part ${Date.now()}`);
    }
  })();

  const relaunched = relaunch();
  const started = Date.now();
  await relaunched.dismissRecovered([entry!.id]);
  const elapsed = Date.now() - started;
  appending = false;
  await writer;

  expect(elapsed).toBeLessThan(500);
  expect(existsSync(localPath)).toBe(true);
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(manifest().items[0]!.seen).toBe(true);
});

test("reconcile and dismiss do not collide on the manifest", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "concurrent manifest");
  const entry = await editSessions.close(localPath);

  const relaunched = relaunch();
  await Promise.all([relaunched.recoveredNotice(), relaunched.dismissRecovered([entry!.id])]);

  const items = manifest().items;
  expect(items).toHaveLength(1);
  expect(items[0]?.id).toBe(entry!.id);
  expect(items[0]?.seen).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("concurrent manifest");
});

test("a manifest entry with no folder is dropped and deletes nothing", async () => {
  const folderName = "notes.txt 2026-12-08 10.00.00";
  writeManifest([
    {
      id: randomUUID(),
      folder: `server.example/${folderName}`,
      fileName: "notes.txt",
      host: "server.example",
      remotePath: REMOTE,
      baseline: null,
      kept: true,
      seen: false,
    },
  ]);

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(manifest().items).toHaveLength(0);
});

test("a null-baseline entry with a user file at the path is kept", async () => {
  const folderName = "notes.txt 2026-12-08 10.00.00";
  const folder = makeEditedFolder("server.example", folderName, "notes.txt", "user edit");
  writeManifest([
    {
      id: randomUUID(),
      folder: `server.example/${folderName}`,
      fileName: "notes.txt",
      host: "server.example",
      remotePath: REMOTE,
      baseline: null,
      kept: false,
      seen: false,
    },
  ]);

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("user edit");
  expect(manifest().items).toHaveLength(1);
  expect(manifest().items[0]!.kept).toBe(true);
});

test("an unchanged clean session is removed at launch even with a .DS_Store", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  writeFileSync(join(folder, ".DS_Store"), "finder junk");
  await editSessions.close(localPath);

  const relaunched = relaunch();
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(existsSync(folder)).toBe(false);
  expect(manifest().items).toHaveLength(0);
});

test("an unknown folder holding only a document named .DS_Store is kept", async () => {
  const folder = makeEditedFolder("server.example", "notes 2026-12-08 10.00.00", ".DS_Store", "real document");

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(join(folder, ".DS_Store"), "utf8")).toBe("real document");
  expect(manifest().items).toHaveLength(1);
});

test("a late save after a clean close survives the next launch", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);
  writeFileSync(localPath, "late save");

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(localPath, "utf8")).toBe("late save");
  expect(filesIn(folder)).toEqual(["notes.txt"]);
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a kept entry stays visible across launches until Dismiss", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "kept across launches");
  const entry = await editSessions.close(localPath);
  const folder = dirname(localPath);

  const first = relaunch();
  expect((await first.recoveredNotice())?.count).toBe(1);
  await first.dismissRecovered([entry!.id]);

  const second = relaunch();
  expect(await second.recoveredNotice()).toBeNull();
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("kept across launches");
});

test("moving a folder in Finder drops the entry and touches nothing", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "moved by the user");
  await editSessions.close(localPath);
  const moved = join(userDataRoot, "moved-edit");
  renameSync(dirname(localPath), moved);

  const relaunched = relaunch();
  expect(await relaunched.recoveredNotice()).toBeNull();
  expect(readFileSync(join(moved, "notes.txt"), "utf8")).toBe("moved by the user");
  expect(manifest().items).toHaveLength(0);
});

test("deleting one kept folder deletes no sibling content", async () => {
  endpoint.files.set("/remote/other.txt", Buffer.from("other"));
  const first = await editSessions.open("s1", REMOTE);
  const second = await editSessions.open("s2", "/remote/other.txt");
  writeFileSync(first, "first kept");
  writeFileSync(second, "second kept");
  await editSessions.closeAll();
  rmSync(dirname(first), { recursive: true, force: true });

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(second, "utf8")).toBe("second kept");
  expect(manifest().items).toHaveLength(1);
});

test("an empty folder is removed and its entry dropped", async () => {
  const folderName = "empty.txt 2026-12-08 10.00.00";
  const folder = join(editedRoot(), "server.example", folderName);
  mkdirSync(folder, { recursive: true });
  writeManifest([
    {
      id: randomUUID(),
      folder: `server.example/${folderName}`,
      fileName: "empty.txt",
      host: "server.example",
      remotePath: "/remote/empty.txt",
      baseline: null,
      kept: true,
      seen: false,
    },
  ]);

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(existsSync(folder)).toBe(false);
  expect(manifest().items).toHaveLength(0);
});

test("a crash leftover folder surfaces in the same launch as a kept entry", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "kept entry");
  await editSessions.close(localPath);
  const leftover = makeEditedFolder("server.example", "report.txt 2026-12-08 11.00.00", "report.txt", "crash leftover");

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();
  const items = manifest().items;

  expect(notice?.count).toBe(2);
  expect(items).toHaveLength(2);
  expect(items.every((item) => item.kept)).toBe(true);
  expect(readFileSync(documentIn(leftover), "utf8")).toBe("crash leftover");
  expect(readFileSync(localPath, "utf8")).toBe("kept entry");
});

test("an editor swap file keeps its folder", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);
  writeFileSync(join(folder, "notes.txt~"), "editor backup");

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(filesIn(folder).sort()).toEqual(["notes.txt", "notes.txt~"]);
  expect(readFileSync(join(folder, "notes.txt~"), "utf8")).toBe("editor backup");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a write between the clean check and the quarantine rename is kept", async () => {
  const localPath = await editSessions.open("s1", REMOTE);
  const folder = dirname(localPath);
  await editSessions.close(localPath);

  const relaunched = relaunch({
    beforeQuarantine: (folderPath) => writeFileSync(join(folderPath, "notes.txt"), "late change"),
  });
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(existsSync(folder)).toBe(true);
  expect(readFileSync(localPath, "utf8")).toBe("late change");
  expect(manifest().items[0]!.kept).toBe(true);
});

test("a clean leftover in Edit Cleanup is deleted at launch", async () => {
  const folderName = "notes.txt 2026-12-08 10.00.00";
  const id = randomUUID();
  const quarantine = join(cleanupRoot(), id);
  mkdirSync(quarantine, { recursive: true });
  writeFileSync(join(quarantine, "notes.txt"), "clean content");
  writeManifest([
    {
      id,
      folder: `server.example/${folderName}`,
      fileName: "notes.txt",
      host: "server.example",
      remotePath: REMOTE,
      baseline: baselineOf(join(quarantine, "notes.txt")),
      kept: false,
      seen: false,
    },
  ]);

  expect(await editSessions.recoveredNotice()).toBeNull();
  expect(existsSync(quarantine)).toBe(false);
  expect(manifest().items).toHaveLength(0);
});

test("a UUID cleanup leftover without a manifest entry is restored, not deleted", async () => {
  const id = randomUUID();
  const quarantine = join(cleanupRoot(), id);
  mkdirSync(quarantine, { recursive: true });
  writeFileSync(join(quarantine, "notes.txt"), "lost content");

  const notice = await editSessions.recoveredNotice();
  const keptFolder = join(editedRoot(), "Unknown server", id);

  expect(notice?.count).toBe(1);
  expect(existsSync(quarantine)).toBe(false);
  expect(readFileSync(join(keptFolder, "notes.txt"), "utf8")).toBe("lost content");
  expect(manifest().items[0]?.folder).toBe(`Unknown server/${id}`);
});

test("a corrupt manifest keeps every folder once and preserves its bytes", async () => {
  const first = makeEditedFolder("server.example", "a.txt 2026-12-08 10.00.00", "a.txt", "alpha");
  const second = makeEditedFolder("server.example", "b.txt 2026-12-08 10.01.00", "b.txt", "beta");
  writeFileSync(join(second, "b.txt~"), "backup");
  writeFileSync(manifestPath(), "{not json");

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(2);
  expect(readFileSync(join(first, "a.txt"), "utf8")).toBe("alpha");
  expect(readFileSync(join(second, "b.txt"), "utf8")).toBe("beta");
  expect(readFileSync(join(second, "b.txt~"), "utf8")).toBe("backup");
  expect(manifest().items).toHaveLength(2);
  expect(manifest().items.every((item) => item.kept && !item.seen)).toBe(true);
  expect(readdirSync(userDataRoot).some((name) => name.startsWith("edit-sessions.corrupt-"))).toBe(true);
});

test("a missing manifest adopts existing folders as kept", async () => {
  const folder = makeEditedFolder("server.example", "lost.txt 2026-12-08 10.00.00", "lost.txt", "lost");

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(documentIn(folder), "utf8")).toBe("lost");
  expect(manifest().items).toHaveLength(1);
});

test("the manifest drops invalid folder paths without touching anything", async () => {
  const folderName = "good.txt 2026-12-08 10.00.00";
  const folder = makeEditedFolder("server.example", folderName, "good.txt", "good");
  const outside = join(userDataRoot, "outside-folder");
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, "outside.txt"), "outside");
  const goodId = randomUUID();
  writeManifest([
    {
      id: randomUUID(),
      folder: "../outside-folder",
      fileName: "outside.txt",
      host: "server.example",
      remotePath: "/remote/outside.txt",
      baseline: null,
      kept: true,
      seen: false,
    },
    {
      id: randomUUID(),
      folder: "server.example/a/b",
      fileName: "b.txt",
      host: "server.example",
      remotePath: "/remote/b.txt",
      baseline: null,
      kept: true,
      seen: false,
    },
    {
      id: randomUUID(),
      folder: "/tmp/absolute",
      fileName: "absolute.txt",
      host: "server.example",
      remotePath: "/remote/absolute.txt",
      baseline: null,
      kept: true,
      seen: false,
    },
    {
      id: goodId,
      folder: `server.example/${folderName}`,
      fileName: "good.txt",
      host: "server.example",
      remotePath: "/remote/good.txt",
      baseline: baselineOf(join(folder, "good.txt")),
      kept: true,
      seen: false,
    },
  ]);

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(join(folder, "good.txt"), "utf8")).toBe("good");
  expect(readFileSync(join(outside, "outside.txt"), "utf8")).toBe("outside");
  expect(manifest().items.map((item) => item.id)).toEqual([goodId]);
});

test("an entry whose id is not a generated id is treated as an unknown folder", async () => {
  const folderName = "id.txt 2026-12-08 10.00.00";
  const folder = makeEditedFolder("server.example", folderName, "id.txt", "id content");
  writeManifest([
    {
      id: "../escape",
      folder: `server.example/${folderName}`,
      fileName: "id.txt",
      host: "server.example",
      remotePath: "/remote/id.txt",
      baseline: baselineOf(join(folder, "id.txt")),
      kept: false,
      seen: false,
    },
  ]);

  const notice = await editSessions.recoveredNotice();

  expect(notice?.count).toBe(1);
  expect(readFileSync(join(folder, "id.txt"), "utf8")).toBe("id content");
  expect(manifest().items).toHaveLength(1);
  expect(manifest().items[0]!.kept).toBe(true);
  expect(manifest().items[0]!.id).not.toBe("../escape");
});

test("a symlinked server directory outside the root is left alone", async () => {
  const folderName = "notes.txt 2026-12-08 10.00.00";
  const outside = join(userDataRoot, "outside-server");
  const outsideFolder = join(outside, folderName);
  mkdirSync(outsideFolder, { recursive: true });
  writeFileSync(join(outsideFolder, "notes.txt"), "outside content");
  mkdirSync(editedRoot(), { recursive: true });
  symlinkSync(outside, join(editedRoot(), "server.example"), "junction");
  writeManifest([
    {
      id: randomUUID(),
      folder: `server.example/${folderName}`,
      fileName: "notes.txt",
      host: "server.example",
      remotePath: REMOTE,
      baseline: baselineOf(join(outsideFolder, "notes.txt")),
      kept: false,
      seen: false,
    },
  ]);

  const notice = await editSessions.recoveredNotice();

  expect(notice).toBeNull();
  expect(readFileSync(join(outsideFolder, "notes.txt"), "utf8")).toBe("outside content");
  expect(manifest().items).toHaveLength(1);
});

test("remote files named like the old metadata file are ordinary documents", async () => {
  const lower = "/remote/.crane-session.json";
  const upper = "/remote/.CRANE-SESSION.JSON";
  endpoint.files.set(lower, Buffer.from("lower original"));
  endpoint.files.set(upper, Buffer.from("upper original"));
  const lowerPath = await editSessions.open("s1", lower);
  const upperPath = await editSessions.open("s2", upper);
  writeFileSync(lowerPath, "lower saved");
  writeFileSync(upperPath, "upper saved");
  await editSessions.closeAll();

  const folders = serverFolders();
  expect(folders).toHaveLength(2);
  const documents = folders.map((name) => filesIn(join(editedRoot(), "server.example", name)));
  expect(documents).toContainEqual([".crane-session.json"]);
  expect(documents).toContainEqual([".CRANE-SESSION.JSON"]);

  const relaunched = relaunch();
  const notice = await relaunched.recoveredNotice();

  expect(notice?.count).toBe(2);
  expect(readFileSync(lowerPath, "utf8")).toBe("lower saved");
  expect(readFileSync(upperPath, "utf8")).toBe("upper saved");
  expect(manifest().items).toHaveLength(2);
});

test("dot host names stay inside Edited Files", async () => {
  for (const host of [".", ".."]) {
    editSessions = new EditSessions({ host: () => host } as unknown as SessionManager, (event) => events.push(event), {
      saveDebounceMs: 250,
      pollIntervalMs: 20,
      uploadTimeoutMs: 300,
    });
    const localPath = await editSessions.open("s1", REMOTE);
    writeFileSync(localPath, `host ${host}`);
    await editSessions.close(localPath);
  }

  expect(serverFolders("_")).toHaveLength(2);
  expect(readdirSync(editedRoot())).toEqual(["_"]);
});

test("long file names keep their extension inside a path component", async () => {
  const name = `${"a".repeat(240)}.txt`;
  const firstRemote = `/remote/a/${name}`;
  const secondRemote = `/remote/b/${name}`;
  endpoint.files.set(firstRemote, Buffer.from("first"));
  endpoint.files.set(secondRemote, Buffer.from("second"));
  const first = await editSessions.open("s1", firstRemote);
  const second = await editSessions.open("s2", secondRemote);
  writeFileSync(first, "long first");
  writeFileSync(second, "long second");

  await editSessions.closeAll();

  const folders = serverFolders();
  expect(folders).toHaveLength(2);
  for (const folder of folders) {
    expect(Buffer.byteLength(folder)).toBeLessThanOrEqual(255);
    expect(filesIn(join(editedRoot(), "server.example", folder))).toEqual([name]);
  }
  expect(
    folders.map((folder) => readFileSync(documentIn(join(editedRoot(), "server.example", folder)), "utf8")).sort(),
  ).toEqual(["long first", "long second"]);
});

test("fifty known and unknown folders all surface in one fast pass", async () => {
  const items: TestEntry[] = [];
  for (let index = 0; index < 25; index += 1) {
    const folderName = `known-${index}.txt 2026-12-08 10.00.00`;
    const folder = makeEditedFolder("server.example", folderName, "notes.txt", `known ${index}`);
    items.push({
      id: randomUUID(),
      folder: `server.example/${folderName}`,
      fileName: "notes.txt",
      host: "server.example",
      remotePath: `/known/${index}`,
      baseline: baselineOf(join(folder, "notes.txt")),
      kept: true,
      seen: false,
    });
  }
  for (let index = 0; index < 25; index += 1) {
    makeEditedFolder("server.example", `crash-${index}.txt 2026-12-08 11.00.00`, "notes.txt", `crash ${index}`);
  }
  writeManifest(items);

  const relaunched = relaunch();
  const started = Date.now();
  const notice = await relaunched.recoveredNotice();
  const elapsed = Date.now() - started;

  expect(notice?.count).toBe(50);
  expect(manifest().items).toHaveLength(50);
  expect(elapsed).toBeLessThan(3_000);
});

test("a corrupt manifest is kept before a new one is written", async () => {
  mkdirSync(editedRoot(), { recursive: true });
  writeFileSync(manifestPath(), "{not json");

  expect(await editSessions.recoveredNotice()).toBeNull();
  const backup = readdirSync(userDataRoot).find((name) => name.startsWith("edit-sessions.corrupt-"));
  expect(backup).toBeTruthy();
  expect(readFileSync(join(userDataRoot, backup!), "utf8")).toBe("{not json");

  const localPath = await editSessions.open("s1", REMOTE);
  writeFileSync(localPath, "after corrupt");
  await editSessions.close(localPath);

  expect(manifest().items).toHaveLength(1);
  expect(readdirSync(userDataRoot).filter((name) => name.startsWith("edit-sessions.corrupt-"))).toHaveLength(1);
});

test("a missing remote file leaves no entry or folder", async () => {
  await expect(editSessions.open("s1", "/remote/missing.txt")).rejects.toThrow("Remote file not found");
  expect(manifest().items).toHaveLength(0);
  expect(serverFolders()).toHaveLength(0);
  expect(endpoint.disposed).toBe(true);
});

test("a download that finishes after shutdown starts is not registered", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = endpoint.createReadStream.bind(endpoint);
  endpoint.createReadStream = async (remotePath: string) => {
    await gate;
    return original(remotePath);
  };

  const opening = editSessions.open("s1", REMOTE);
  await waitFor(() => manifest().items.length === 1);
  editSessions.beginShutdown();
  release();

  await expect(opening).rejects.toThrow("Crane is shutting down");
  expect(manifest().items).toHaveLength(0);
  expect(serverFolders()).toHaveLength(0);
  expect(readdirSync(cleanupRoot()).filter((name) => name.endsWith(".download"))).toHaveLength(0);
});

test("a failed download leaves no entry or folder", async () => {
  endpoint.createReadStream = async () =>
    Readable.from(
      (async function* () {
        yield Buffer.from("partial");
        throw new Error("Download interrupted");
      })(),
    );
  await expect(editSessions.open("s1", REMOTE)).rejects.toThrow("Download interrupted");
  expect(manifest().items).toHaveLength(0);
  expect(serverFolders()).toHaveLength(0);
  expect(readdirSync(cleanupRoot()).filter((name) => name.endsWith(".download"))).toHaveLength(0);
  expect(endpoint.disposed).toBe(true);
});

test("a file dropped into the reserved folder during the download survives and fails the open", async () => {
  const stream = new PassThrough();
  endpoint.createReadStream = async () => stream;

  const opening = editSessions.open("s1", REMOTE);
  await waitFor(() => manifest().items.length === 1 && serverFolders().length === 1);
  const item = manifest().items[0]!;
  const destination = join(folderPath(item.folder), "notes.txt");
  writeFileSync(destination, "user file");
  stream.end(Buffer.from("original"));

  await expect(opening).rejects.toThrow();
  expect(readFileSync(destination, "utf8")).toBe("user file");
  expect(manifest().items).toHaveLength(0);

  const relaunched = relaunch();
  expect((await relaunched.recoveredNotice())?.count).toBe(1);
  expect(readFileSync(destination, "utf8")).toBe("user file");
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
