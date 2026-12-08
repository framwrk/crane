import { Readable } from "node:stream";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { test } from "node:test";
import { tmpdir } from "node:os";

const CHUNK = 8 * 1024 * 1024;
const sessions = { status: () => "connected", transferConcurrency: () => 3 } as unknown as SessionManager;

interface Fixture {
  root: string;
  source: string;
  dest: string;
  local: TransferEndpoint;
  cleanup: () => Promise<void>;
}

interface ShutdownResult {
  timedOut: boolean;
  remaining: number;
}

function wrap(endpoint: TransferEndpoint, overrides: Partial<TransferEndpoint>): TransferEndpoint {
  return new Proxy(endpoint, {
    get(target, key) {
      const value = key in overrides ? Reflect.get(overrides, key) : Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function fixture(): Promise<Fixture> {
  const root = await fs.mkdtemp(`${tmpdir()}/crane-shutdown-`);
  const source = `${root}/source`;
  const dest = `${root}/dest`;
  await fs.mkdir(source);
  await fs.mkdir(dest);
  const local = makeEndpoint(sessions, { kind: "local" });
  return { root, source, dest, local, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}

function harness(source: TransferEndpoint, dest: TransferEndpoint): TransferQueue {
  const queue = new TransferQueue(
    sessions,
    {
      onUpdate: () => {},
      onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
    },
    3,
    (_sessions, ref) => (ref.kind === "local" ? source : dest),
  );
  return queue;
}

function stopAtHalfChunk(local: TransferEndpoint, onHalf: () => void): TransferEndpoint {
  let first = true;
  return wrap(local, {
    createReadStream: async (p, options) => {
      const read = await local.createReadStream(p, options);
      if (!first) return read;
      first = false;
      return Readable.from(
        (async function* () {
          let emitted = 0;
          for await (const chunk of read) {
            emitted += chunk.length;
            yield chunk;
            if (emitted >= CHUNK) {
              onHalf();
              break;
            }
          }
        })(),
      );
    },
  });
}

function enqueue(queue: TransferQueue, sourceBase: string, destDir: string): void {
  queue.enqueue({
    from: { kind: "local" },
    to: { kind: "sftp", sessionId: "test" },
    sourceBase,
    destDir,
    names: ["a"],
  });
}

async function shutdownMidFile(
  f: Fixture,
  dest: TransferEndpoint,
  timeoutMs?: number,
): Promise<{ queue: TransferQueue; result: ShutdownResult }> {
  await fs.writeFile(`${f.source}/a`, Buffer.alloc(CHUNK * 2, 27));
  const control: { queue?: TransferQueue; shutdown?: Promise<ShutdownResult>; release?: () => void } = {};
  const halfway = new Promise<void>((resolve) => (control.release = resolve));
  const source = stopAtHalfChunk(f.local, () => {
    if (!control.queue) throw new Error("queue not ready");
    assert.equal(control.queue.hasActiveTransfers(), true, "the job is still copying");
    control.shutdown = control.queue.shutdown(timeoutMs);
    control.release?.();
  });
  const queue = harness(source, dest);
  control.queue = queue;
  enqueue(queue, f.source, f.dest);

  await halfway;
  assert.ok(control.shutdown, "shutdown must have started");
  return { queue, result: await control.shutdown };
}

test("shutdown mid-file cancels the job and removes its staging file", async () => {
  const f = await fixture();
  try {
    const { queue, result } = await shutdownMidFile(f, f.local);

    assert.deepEqual(result, { timedOut: false, remaining: 0 });
    assert.equal(queue.hasActiveTransfers(), false);
    assert.equal(queue.snapshots()[0].state, "canceled");
    assert.deepEqual(await fs.readdir(f.dest), [], "no staging file may survive the quit");
  } finally {
    await f.cleanup();
  }
});

test("shutdown with no active transfers returns immediately", async () => {
  const f = await fixture();
  try {
    const queue = harness(f.local, f.local);
    assert.equal(queue.hasActiveTransfers(), false);
    assert.deepEqual(await queue.shutdown(5000), { timedOut: false, remaining: 0 });
  } finally {
    await f.cleanup();
  }
});

test("shutdown stops waiting when staging cleanup hangs", async () => {
  const f = await fixture();
  try {
    const dest = wrap(f.local, { removeFile: () => new Promise<void>(() => {}) });
    const { result } = await shutdownMidFile(f, dest, 25);

    assert.equal(result.timedOut, true);
    assert.equal(result.remaining, 1);
  } finally {
    await f.cleanup();
  }
});

test("activeCount includes a paused local copy and clears after shutdown", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, Buffer.alloc(1024, 7));
    const queue = harness(f.local, f.local);
    const id = queue.enqueue({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: f.source,
      destDir: f.dest,
      names: ["a"],
    });
    queue.pause(id);

    assert.equal(queue.activeCount(), 1, "a paused job is still unfinished");
    assert.equal(queue.hasActiveTransfers(), true);
    await queue.shutdown();
    assert.equal(queue.activeCount(), 0);
    assert.deepEqual(await fs.readdir(f.dest), [], "no staging file may survive shutdown");
  } finally {
    await f.cleanup();
  }
});

test("shutdown stops admitting new transfers and retries before its snapshot", async () => {
  const f = await fixture();
  try {
    const queue = harness(f.local, f.local);
    const closing = queue.shutdown();
    assert.throws(() => enqueue(queue, f.source, f.dest), /Crane is closing/);
    assert.throws(() => queue.retry("t1"), /Crane is closing/);
    await closing;
    assert.throws(() => enqueue(queue, f.source, f.dest), /Crane is closing/);
  } finally {
    await f.cleanup();
  }
});

test("a settled window close reopens the queue and a quit keeps it sealed", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "reopen");
    const queue = harness(f.local, f.local);
    await queue.shutdown();
    assert.throws(() => enqueue(queue, f.source, f.dest), /Crane is closing/);

    queue.endShutdown();
    const id = queue.enqueue({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: f.source,
      destDir: f.dest,
      names: ["a"],
    });
    assert.equal(typeof id, "string");
    assert.doesNotThrow(() => queue.retry("missing"));

    queue.beginShutdown();
    assert.throws(() => enqueue(queue, f.source, f.dest), /Crane is closing/);
    await queue.shutdown();
  } finally {
    await f.cleanup();
  }
});

test("activeCount includes a job waiting on a conflict", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "new");
    await fs.writeFile(`${f.dest}/a`, "old");
    let conflictJobId: string | null = null;
    const queue = new TransferQueue(
      sessions,
      {
        onUpdate: () => {},
        onConflict: (prompt) => {
          conflictJobId = prompt.jobId;
        },
      },
      3,
      (_sessions, ref) => (ref.kind === "local" ? f.local : f.local),
    );
    queue.enqueue({
      from: { kind: "local" },
      to: { kind: "local" },
      sourceBase: f.source,
      destDir: f.dest,
      names: ["a"],
    });

    for (let i = 0; i < 200 && conflictJobId === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(conflictJobId, "the conflict prompt must open");
    assert.equal(queue.activeCount(), 1, "a conflict-waiting job is still unfinished");

    queue.resolveConflict(conflictJobId, "skip", true);
    await queue.shutdown();
    assert.equal(queue.activeCount(), 0);
  } finally {
    await f.cleanup();
  }
});
