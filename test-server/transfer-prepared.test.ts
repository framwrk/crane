// Prepared copies: a finished comparison hands the queue an exact list, and
// the queue copies only that list and stops any file that changed since.
import type { ComparisonEntry, ComparisonExecuteResult } from "../src/shared/comparison/comparison.types";
import { DirectoryComparisons, sessionSideResolver } from "../src/main/services/directory-comparison";
import type { PlannedFile } from "../src/shared/comparison/comparison-plan";
import { Readable } from "node:stream";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { expect } from "bun:test";
import { promises as fs } from "node:fs";
import { localPath } from "../src/shared/path/path.utils";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { test } from "bun:test";
import { tmpdir } from "node:os";

// Paths in the form the app uses, so they compare equal to what it reports on any OS.
const { join } = localPath;

const CHUNK = 8 * 1024 * 1024;
const sessions = { status: () => "connected", transferConcurrency: () => 3 } as unknown as SessionManager;

function wrap(endpoint: TransferEndpoint, overrides: Partial<TransferEndpoint>): TransferEndpoint {
  return new Proxy(endpoint, {
    get(target, key) {
      const value = key in overrides ? Reflect.get(overrides, key) : Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

interface Setup {
  root: string;
  src: string;
  dst: string;
  local: TransferEndpoint;
  cleanup: () => Promise<void>;
}

async function setup(tree: {
  src: Record<string, string | Buffer | null>;
  dst?: Record<string, string | Buffer | null>;
}): Promise<Setup> {
  // Real path, since the comparison resolves roots through symlinks such as /var.
  const root = localPath.fromNative(await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-prepared-"))));
  const src = join(root, "src");
  const dst = join(root, "dst");
  const write = async (base: string, files: Record<string, string | Buffer | null>): Promise<void> => {
    await fs.mkdir(base, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      const path = join(base, rel);
      if (body === null) {
        await fs.mkdir(path, { recursive: true });
      } else {
        await fs.mkdir(join(path, ".."), { recursive: true });
        await fs.writeFile(path, body);
      }
    }
  };
  await write(src, tree.src);
  await write(dst, tree.dst ?? {});
  // Destination copies are older, so a same-size edit still reads as changed.
  const old = new Date(Date.UTC(2020, 0, 1));
  for (const rel of Object.keys(tree.dst ?? {})) await fs.utimes(join(dst, rel), old, old);
  const local = makeEndpoint(sessions, { kind: "local" });
  return { root, src, dst, local, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

async function listTree(base: string): Promise<string[]> {
  return (await fs.readdir(base, { recursive: true })).map((p) => localPath.fromNative(String(p))).sort();
}

interface Harness {
  queue: TransferQueue;
  service: DirectoryComparisons;
  comparisonId: string;
  rows: Map<string, ComparisonEntry>;
  ids: (...relPaths: string[]) => number[];
  execute: (rowIds: number[]) => Promise<ComparisonExecuteResult>;
  done: (jobId: string) => Promise<TransferJobSnapshot>;
}

/** Compare src with dst for real, then copy through a queue whose endpoints may be wrapped. */
async function compare(
  s: Setup,
  endpoints: { source?: TransferEndpoint; dest?: TransferEndpoint } = {},
  onUpdate?: (snapshot: TransferJobSnapshot, queue: TransferQueue) => void,
): Promise<Harness> {
  const waiters = new Map<string, (s: TransferJobSnapshot) => void>();
  const finished = new Map<string, TransferJobSnapshot[]>();
  const queue: TransferQueue = new TransferQueue(
    sessions,
    {
      onUpdate: (snapshot) => onUpdate?.(snapshot, queue),
      onConflict: () => {
        throw new Error("a prepared copy must never ask about conflicts");
      },
      record: (snapshot) => {
        finished.set(snapshot.id, [...(finished.get(snapshot.id) ?? []), snapshot]);
        waiters.get(snapshot.id)?.(snapshot);
      },
    },
    3,
    // Both sides are local disks here; the refs only tell source from destination.
    (_sessions, ref) => (ref.kind === "local" ? (endpoints.source ?? s.local) : (endpoints.dest ?? s.local)),
    () => ({ verification: "metadata" }),
  );
  const service = new DirectoryComparisons(sessionSideResolver({} as SessionManager));
  const direction = {
    source: { ref: { kind: "local" as const }, path: s.src },
    destination: { ref: { kind: "local" as const }, path: s.dst },
  };
  const started = await service.start(direction);
  if (!started.ok) throw new Error(started.message);
  const comparisonId = started.summary.comparisonId;
  for (let i = 0; service.summary(comparisonId).status === "scanning"; i++) {
    if (i > 2000) throw new Error("comparison did not settle");
    await Bun.sleep(1);
  }
  expect(service.summary(comparisonId).status).toBe("complete");
  const page = service.page(comparisonId, 0, 1000);
  const rows = new Map(page.entries.map((entry) => [entry.relPath, entry]));
  return {
    queue,
    service,
    comparisonId,
    rows,
    ids: (...relPaths) =>
      relPaths.map((relPath) => {
        const row = rows.get(relPath);
        if (!row) throw new Error(`no row for ${relPath}`);
        return row.id;
      }),
    // The destination ref is a stand-in so the factory can tell the sides apart.
    execute: (rowIds) =>
      service.execute({ comparisonId, direction, rowIds }, (copy) =>
        queue.enqueuePrepared({ ...copy, to: { kind: "sftp", sessionId: "dest" } }),
      ),
    done: (jobId) =>
      new Promise((resolve) => {
        const seen = finished.get(jobId);
        if (seen?.length) resolve(seen.at(-1)!);
        waiters.set(jobId, resolve);
      }),
  };
}

function jobOf(result: ComparisonExecuteResult): string {
  if (!result.ok) throw new Error(`refused: ${result.message}`);
  return result.jobId;
}

test("copies only selected rows: deselected descendants, late files, and destination-only files are left alone", async () => {
  const s = await setup({
    src: {
      "a/keep.txt": "keep",
      "a/skip.txt": "skip",
      "a/sub/deep.txt": "deep",
      empty: null,
      "changed.txt": "new content",
      "same.txt": "same",
    },
    dst: { "only-dest.txt": "mine", "changed.txt": "old", "same.txt": "same" },
  });
  try {
    const h = await compare(s);
    const result = await h.execute(h.ids("a/keep.txt", "empty", "changed.txt"));
    expect(result).toMatchObject({ ok: true, filesCreated: 1, filesReplaced: 1, foldersCreated: 2, totalBytes: 15 });
    // Files that appear after the comparison are never picked up.
    await fs.writeFile(join(s.src, "a", "late.txt"), "late");
    await fs.writeFile(join(s.src, "empty", "late.txt"), "late");
    const snapshot = await h.done(jobOf(result));
    expect(snapshot.state).toBe("completed");
    expect(snapshot.fromComparison).toBe(true);
    expect(snapshot.totalFiles).toBe(2);
    expect(await listTree(s.dst)).toEqual(["a", "a/keep.txt", "changed.txt", "empty", "only-dest.txt", "same.txt"]);
    expect(await fs.readFile(join(s.dst, "changed.txt"), "utf8")).toBe("new content");
    expect(await fs.readFile(join(s.dst, "only-dest.txt"), "utf8")).toBe("mine");
  } finally {
    await s.cleanup();
  }
});

test("each comparison can be executed once", async () => {
  const s = await setup({ src: { "a.txt": "a" } });
  try {
    const h = await compare(s);
    const ids = h.ids("a.txt");
    const first = await h.execute(ids);
    await h.done(jobOf(first));
    expect(await h.execute(ids)).toMatchObject({ ok: false, message: expect.stringMatching(/already been used/) });
    expect(() => h.service.summary(h.comparisonId)).toThrow();
    expect(h.queue.snapshots().length).toBe(1);
  } finally {
    await s.cleanup();
  }
});

test("a destination that appears after the comparison stops that file; the others still copy", async () => {
  const s = await setup({ src: { "new.txt": "from source", "other.txt": "other" } });
  try {
    const h = await compare(s);
    await fs.writeFile(join(s.dst, "new.txt"), "someone else's");
    const snapshot = await h.done(jobOf(await h.execute(h.ids("new.txt", "other.txt"))));
    expect(snapshot.state).toBe("failed");
    expect(snapshot.doneFiles).toBe(1);
    expect(snapshot.errors).toEqual([
      { relPath: "new.txt", message: expect.stringMatching(/destination of new\.txt has changed since the comparison/) },
    ]);
    expect(await fs.readFile(join(s.dst, "new.txt"), "utf8")).toBe("someone else's");
    expect(await fs.readFile(join(s.dst, "other.txt"), "utf8")).toBe("other");
  } finally {
    await s.cleanup();
  }
});

test("a replaced destination that changed since the comparison is kept", async () => {
  const s = await setup({ src: { "f.txt": "source version" }, dst: { "f.txt": "old" } });
  try {
    const h = await compare(s);
    expect(h.rows.get("f.txt")?.classification).toBe("changed");
    await fs.writeFile(join(s.dst, "f.txt"), "edited meanwhile");
    const snapshot = await h.done(jobOf(await h.execute(h.ids("f.txt"))));
    expect(snapshot.state).toBe("failed");
    expect(snapshot.errors[0]?.message).toMatch(/destination of f\.txt has changed/);
    expect(await fs.readFile(join(s.dst, "f.txt"), "utf8")).toBe("edited meanwhile");
  } finally {
    await s.cleanup();
  }
});

test("a source that changed since the comparison is not copied", async () => {
  const s = await setup({ src: { "f.txt": "compared" } });
  try {
    const h = await compare(s);
    await fs.writeFile(join(s.src, "f.txt"), "edited after the preview");
    const snapshot = await h.done(jobOf(await h.execute(h.ids("f.txt"))));
    expect(snapshot.state).toBe("failed");
    expect(snapshot.errors[0]?.message).toMatch(/source of f\.txt has changed/);
    expect(await listTree(s.dst)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

test("a destination written while the file copies is not replaced at commit", async () => {
  const s = await setup({ src: { "race.txt": "from source" } });
  try {
    let raced = false;
    const dest = wrap(s.local, {
      setMeta: async (p, meta) => {
        if (!raced) {
          raced = true;
          await fs.writeFile(join(s.dst, "race.txt"), "arrived during the copy");
        }
        return s.local.setMeta(p, meta);
      },
    });
    const h = await compare(s, { dest });
    const snapshot = await h.done(jobOf(await h.execute(h.ids("race.txt"))));
    expect(raced).toBe(true);
    expect(snapshot.state).toBe("failed");
    expect(snapshot.errors[0]?.message).toMatch(/destination of race\.txt has changed/);
    expect(await fs.readFile(join(s.dst, "race.txt"), "utf8")).toBe("arrived during the copy");
    expect((await listTree(s.dst)).some((name) => name.endsWith(".crane-part"))).toBe(false);
  } finally {
    await s.cleanup();
  }
});

test("a destination folder swapped for a link is refused instead of followed", async () => {
  const s = await setup({ src: { "box/f.txt": "f" }, dst: { "box/keep.txt": "keep" } });
  const elsewhere = join(s.root, "elsewhere");
  try {
    const h = await compare(s);
    expect(h.rows.get("box")?.classification).toBe("matched-directory");
    await fs.rm(join(s.dst, "box"), { recursive: true });
    await fs.mkdir(elsewhere);
    await fs.symlink(elsewhere, join(s.dst, "box"), "junction");
    const snapshot = await h.done(jobOf(await h.execute(h.ids("box/f.txt"))));
    expect(snapshot.state).toBe("failed");
    expect(snapshot.errors[0]?.message).toMatch(/destination folder box has changed/);
    expect(await fs.readdir(elsewhere)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

test("pause and resume finish only the approved files", async () => {
  const payload = Buffer.alloc(CHUNK * 2 + 7, 3);
  const s = await setup({ src: { "big.bin": payload, "left-out.txt": "no" } });
  try {
    let paused = false;
    const source = wrap(s.local, {
      createReadStream: async (p, options) => {
        const read = await s.local.createReadStream(p, options);
        if (paused) return read;
        paused = true;
        return Readable.from(
          (async function* () {
            let emitted = 0;
            for await (const chunk of read) {
              emitted += chunk.length;
              yield chunk;
              if (emitted > CHUNK) {
                const id = h.queue.snapshots()[0].id;
                h.queue.pause(id);
                // Appears while paused; resuming must not pick it up.
                await fs.writeFile(join(s.src, "while-paused.txt"), "no");
                setTimeout(() => h.queue.resume(id), 20);
                break;
              }
            }
          })(),
        );
      },
    });
    const h = await compare(s, { source });
    const snapshot = await h.done(jobOf(await h.execute(h.ids("big.bin"))));
    expect(paused).toBe(true);
    expect(snapshot.state).toBe("completed");
    expect(snapshot.totalFiles).toBe(1);
    expect(await listTree(s.dst)).toEqual(["big.bin"]);
    expect(await fs.readFile(join(s.dst, "big.bin"))).toEqual(payload);
  } finally {
    await s.cleanup();
  }
});

test("cancel then retry copies the approved list again and nothing more", async () => {
  const payload = Buffer.alloc(CHUNK * 2, 5);
  const s = await setup({ src: { "big.bin": payload, "dir/small.txt": "small", "dir/unselected.txt": "no" } });
  try {
    let canceled = false;
    const source = wrap(s.local, {
      createReadStream: async (p, options) => {
        const read = await s.local.createReadStream(p, options);
        if (canceled || !p.endsWith("big.bin")) return read;
        canceled = true;
        return Readable.from(
          (async function* () {
            let emitted = 0;
            for await (const chunk of read) {
              emitted += chunk.length;
              yield chunk;
              if (emitted >= CHUNK) {
                h.queue.cancel(h.queue.snapshots()[0].id);
                break;
              }
            }
          })(),
        );
      },
    });
    const h = await compare(s, { source });
    const jobId = jobOf(await h.execute(h.ids("big.bin", "dir/small.txt")));
    const first = await h.done(jobId);
    expect(first.state).toBe("canceled");
    expect(await fs.readFile(join(s.dst, "big.bin")).catch(() => null)).toBeNull();

    await fs.writeFile(join(s.src, "dir", "after-cancel.txt"), "no");
    await fs.writeFile(join(s.src, "after-cancel.txt"), "no");
    const retried = new Promise<TransferJobSnapshot>((resolve) => {
      const seen = new Set<TransferJobSnapshot>();
      const poll = (): void => {
        const latest = h.queue.snapshots().find((snap) => snap.id === jobId);
        if (latest && latest.state === "completed" && !seen.has(latest)) resolve(latest);
        else setTimeout(poll, 5);
      };
      poll();
    });
    h.queue.retry(jobId);
    const second = await retried;
    expect(second.totalFiles).toBe(2);
    expect(second.fromComparison).toBe(true);
    expect(await listTree(s.dst)).toEqual(["big.bin", "dir", "dir/small.txt"]);
    expect(await fs.readFile(join(s.dst, "big.bin"))).toEqual(payload);
  } finally {
    await s.cleanup();
  }
});

test("retry after a stopped file still refuses it and keeps what was already copied", async () => {
  const s = await setup({ src: { "a.txt": "a", "b.txt": "b" } });
  try {
    const writes: string[] = [];
    const dest = wrap(s.local, {
      renameReplacing: async (from, to) => {
        writes.push(to);
        return s.local.renameReplacing(from, to);
      },
    });
    const h = await compare(s, { dest });
    await fs.writeFile(join(s.dst, "b.txt"), "appeared");
    const jobId = jobOf(await h.execute(h.ids("a.txt", "b.txt")));
    const first = await h.done(jobId);
    expect(first.state).toBe("failed");
    expect(writes).toEqual([join(s.dst, "a.txt")]);

    const before = h.queue.snapshots().find((snap) => snap.id === jobId);
    h.queue.retry(jobId);
    let second: TransferJobSnapshot | undefined;
    for (let i = 0; i < 2000; i++) {
      second = h.queue.snapshots().find((snap) => snap.id === jobId);
      if (second && second !== before && (second.state === "failed" || second.state === "completed")) break;
      await Bun.sleep(2);
    }
    expect(second?.state).toBe("failed");
    expect(second?.errors.map((e) => e.relPath)).toEqual(["b.txt"]);
    expect(second?.totalFiles).toBe(2);
    // a.txt was committed by the first attempt and is not written again.
    expect(writes).toEqual([join(s.dst, "a.txt")]);
    expect(await fs.readFile(join(s.dst, "b.txt"), "utf8")).toBe("appeared");
  } finally {
    await s.cleanup();
  }
});

test("the queue refuses malformed prepared lists", async () => {
  const s = await setup({ src: {} });
  try {
    const h = await compare(s);
    const base = { from: { kind: "local" as const }, to: { kind: "local" as const }, sourceRoot: s.src, destRoot: s.dst };
    const observed = { kind: "file" as const, size: 1, mtimeMs: 1, timePrecisionMs: 1 };
    const file = (relPath: string): PlannedFile => ({
      relPath,
      action: "create" as const,
      source: observed,
      destination: null,
    });
    expect(() => h.queue.enqueuePrepared({ ...base, dirs: [], files: [] })).toThrow(/Nothing was selected/);
    for (const relPath of ["../escape", "/abs", "a//b", "a/./b", ""]) {
      expect(() => h.queue.enqueuePrepared({ ...base, dirs: [], files: [file(relPath)] })).toThrow(/invalid path/);
    }
    expect(() => h.queue.enqueuePrepared({ ...base, dirs: [], files: [file("x"), file("x")] })).toThrow(/repeats/);
    expect(h.queue.snapshots()).toEqual([]);
  } finally {
    await s.cleanup();
  }
});
