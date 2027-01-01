import { Readable, Writable } from "node:stream";
import { TransferQueue, type TransferQueueOptions } from "../src/main/services/transfer/transfer-queue";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import type { TransferEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import type { TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { TransferRateLimiter } from "../src/main/services/transfer/transfer-rate-limiter";
import type { TransferRequest } from "../src/shared/transfer/transfer.types";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { isWindows } from "../src/shared/platform/platform.utils";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { randomBytes } from "node:crypto";
import { test } from "bun:test";
import { tmpdir } from "node:os";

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
function withChannelPool(endpoint: TransferEndpoint, capacity: number): TransferEndpoint {
  let used = 0;
  const waiters: (() => void)[] = [];
  const acquire = async (): Promise<void> => {
    if (used >= capacity) await new Promise<void>((resolve) => waiters.push(resolve));
    used++;
  };
  const release = (): void => {
    used--;
    waiters.shift()?.();
  };
  const hold = (stream: Readable | Writable): void => void stream.once("close", release);
  return wrap(endpoint, {
    createReadStream: async (p, options) => {
      await acquire();
      try {
        const stream = await endpoint.createReadStream(p, options);
        hold(stream);
        return stream;
      } catch (err) {
        release();
        throw err;
      }
    },
    createWriteStream: async (p, mode, options) => {
      await acquire();
      try {
        const stream = await endpoint.createWriteStream(p, mode, options);
        hold(stream);
        return stream;
      } catch (err) {
        release();
        throw err;
      }
    },
  });
}
async function fixture(): Promise<{
  root: string;
  source: string;
  dest: string;
  local: TransferEndpoint;
  cleanup: () => Promise<void>;
}> {
  const root = await fs.mkdtemp(`${tmpdir()}/crane-transfer-`);
  const source = `${root}/source`;
  const dest = `${root}/dest`;
  await fs.mkdir(source);
  await fs.mkdir(dest);
  const local = makeEndpoint(sessions, { kind: "local" });
  return { root, source, dest, local, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
function harness(
  source: TransferEndpoint,
  dest: TransferEndpoint,
  action = "replace",
  onUpdate?: (s: TransferJobSnapshot, q: TransferQueue) => void,
  concurrency = 3,
  verification: "metadata" | "sha256" = "metadata",
  options: TransferQueueOptions = {},
): {
  queue: TransferQueue;
  run: (sourceBase: string, destDir: string, names: string[]) => Promise<TransferJobSnapshot>;
  records: TransferJobSnapshot[];
} {
  const records: TransferJobSnapshot[] = [];
  const waiters = new Map<string, (s: TransferJobSnapshot) => void>();
  const queue = new TransferQueue(
    sessions,
    {
      onUpdate: (s) => onUpdate?.(s, queue),
      onConflict: (p) => queue.resolveConflict(p.jobId, action as "replace" | "keepBoth", true),
      record: (s) => {
        records.push(s);
        waiters.get(s.id)?.(s);
      },
    },
    concurrency,
    (_sessions, ref) => (ref.kind === "local" ? source : dest),
    () => ({ verification, ...options }),
  );
  return {
    queue,
    run(sourceBase: string, destDir: string, names: string[]) {
      const id = queue.enqueue({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "test" },
        sourceBase,
        destDir,
        names,
      });
      return new Promise<TransferJobSnapshot>((resolve) => waiters.set(id, resolve));
    },
    records,
  };
}

function remoteHarness(
  source: TransferEndpoint,
  dest: TransferEndpoint,
  action = "replace",
  onUpdate?: (s: TransferJobSnapshot, q: TransferQueue) => void,
  concurrency = 3,
): {
  queue: TransferQueue;
  run: (sourceBase: string, destDir: string, names: string[]) => Promise<TransferJobSnapshot>;
} {
  const waiters = new Map<string, (s: TransferJobSnapshot) => void>();
  const queue = new TransferQueue(
    sessions,
    {
      onUpdate: (s) => onUpdate?.(s, queue),
      onConflict: (p) => queue.resolveConflict(p.jobId, action as "replace" | "keepBoth", true),
      record: (s) => waiters.get(s.id)?.(s),
    },
    concurrency,
    (_sessions, ref) => (ref.kind === "sftp" && ref.sessionId === "dest" ? dest : source),
  );
  return {
    queue,
    run(sourceBase: string, destDir: string, names: string[]) {
      const id = queue.enqueue({
        from: { kind: "sftp", sessionId: "source" },
        to: { kind: "sftp", sessionId: "dest" },
        sourceBase,
        destDir,
        names,
      });
      return new Promise<TransferJobSnapshot>((resolve) => waiters.set(id, resolve));
    },
  };
}

test(
  "2,100 mixed files, empty folders, duplicate selection and symlinks",
  async () => {
    const f = await fixture();
    try {
      await fs.mkdir(`${f.source}/tree/empty`, { recursive: true });
      const files = Array.from({ length: 2100 }, (_, i) => [`file-${i}`, Buffer.alloc(i % 257, i % 256)] as const);
      for (let i = 0; i < files.length; i += 50)
        await Promise.all(files.slice(i, i + 50).map(([name, bytes]) => fs.writeFile(`${f.source}/tree/${name}`, bytes)));
      await fs.symlink(f.source, `${f.source}/tree/loop`, "junction");
      let scans = 0;
      const source = wrap(f.local, {
        statOrNull: async (p) => {
          scans++;
          return f.local.statOrNull(p);
        },
      });
      let updates = 0;
      const h = harness(source, f.local, "replace", () => updates++);
      const result = await h.run(f.source, f.dest, ["tree", "tree"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.doneFiles, 2100);
      assert.equal(result.totalFiles, 2100);
      assert.equal(result.skippedFiles, 0);
      assert.equal(result.skippedSymlinks, 1);
      assert.equal(
        result.doneBytes,
        files.reduce((sum, [, b]) => sum + b.length, 0),
      );
      assert.equal(scans, 4201, "readdir metadata should avoid re-statting each child while scanning");
      assert(updates < 200, "per-file completion must not flood renderer IPC");
      assert((await fs.stat(`${f.dest}/tree/empty`)).isDirectory());
      for (const [name, bytes] of files) assert.deepEqual(await fs.readFile(`${f.dest}/tree/${name}`), bytes);
      assert(!(await fs.readdir(`${f.dest}/tree`)).some((name) => name.endsWith(".crane-part")));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 30000 },
);

test("failed concurrent file cannot erase another file's completed bytes", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/good`, Buffer.alloc(8192, 7));
    await fs.writeFile(`${f.source}/bad`, Buffer.alloc(4096, 8));
    const source = wrap(f.local, {
      createReadStream: async (p, options) =>
        p.endsWith("/bad")
          ? Readable.from(
              (async function* () {
                yield Buffer.alloc(2048);
                await new Promise((r) => setTimeout(r, 50));
                throw new Error("Disk read failed");
              })(),
            )
          : f.local.createReadStream(p, options),
    });
    const result = await harness(source, f.local).run(f.source, f.dest, ["bad", "good"]);
    assert.equal(result.state, "failed");
    assert.equal(result.doneFiles, 1);
    assert.equal(result.doneBytes, 8192);
    assert.deepEqual(await fs.readdir(f.dest), ["good"]);
  } finally {
    await f.cleanup();
  }
});

test("verification failure preserves existing destination and unrelated staging file", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "new content");
    await fs.writeFile(`${f.dest}/a`, "original");
    await fs.writeFile(`${f.dest}/a.crane-part`, "belongs to somebody else");
    const dest = wrap(f.local, {
      createWriteStream: async () =>
        new Writable({
          write(_c, _e, cb) {
            cb();
          },
        }),
    });
    const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "failed");
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
    assert.equal(await fs.readFile(`${f.dest}/a.crane-part`, "utf8"), "belongs to somebody else");
    assert.equal(result.doneBytes, 0);
  } finally {
    await f.cleanup();
  }
});

test("large-file retry resumes at the last acknowledged offset, and keep-both name is stable", async () => {
  const f = await fixture();
  try {
    const payload = randomBytes(CHUNK * 2 + 17003);
    await fs.writeFile(`${f.source}/large`, payload);
    await fs.writeFile(`${f.dest}/large`, "original");
    const starts: number[] = [];
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        starts.push(options?.start ?? 0);
        if (starts.length === 1) {
          const inner = await f.local.createReadStream(p, options);
          return Readable.from(
            (async function* () {
              let emitted = 0;
              for await (const chunk of inner) {
                emitted += chunk.length;
                yield chunk;
                if (emitted > CHUNK) break;
              }
              throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
            })(),
          );
        }
        return f.local.createReadStream(p, options);
      },
    });
    const result = await harness(source, f.local, "keepBoth").run(f.source, f.dest, ["large"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(starts.length, 2);
    assert.equal(starts[0], 0);
    assert(starts[1] > 0 && starts[1] <= CHUNK + 256 * 1024, "retry must resume at the confirmed offset");
    assert.equal(result.doneBytes, payload.length);
    assert.deepEqual(await fs.readFile(`${f.dest}/large (2)`), payload);
    assert.equal(await fs.readFile(`${f.dest}/large`, "utf8"), "original");
    assert.deepEqual((await fs.readdir(f.dest)).sort(), ["large", "large (2)"]);
  } finally {
    await f.cleanup();
  }
});

test("a channel error during commit retries the whole small file", async () => {
  const f = await fixture();
  try {
    const payload = Buffer.alloc(8192, 9);
    await fs.writeFile(`${f.source}/a`, payload);
    let calls = 0;
    const dest = wrap(f.local, {
      setMeta: async (p, meta) => {
        if (++calls === 1) throw Object.assign(new Error("Connection reset"), { code: "ECONNRESET" });
        return f.local.setMeta(p, meta);
      },
    });
    const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(calls, 2);
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
    assert.deepEqual(
      (await fs.readdir(f.dest)).filter((name) => name.endsWith(".crane-part")),
      [],
    );
  } finally {
    await f.cleanup();
  }
});

test("source change rejects mixed-version upload and keeps original", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "new content");
    await fs.writeFile(`${f.dest}/a`, "original");
    let calls = 0;
    const source = wrap(f.local, {
      statOrNull: async (p) => {
        const stat = await f.local.statOrNull(p);
        return stat && ++calls >= 3 ? { ...stat, mtimeMs: stat.mtimeMs + 1000 } : stat;
      },
    });
    const result = await harness(source, f.local).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "failed");
    assert.match(result.errors[0].message, /Source changed/);
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
  } finally {
    await f.cleanup();
  }
});

test("permission errors fail closed instead of treating a destination as empty", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "new");
    await fs.writeFile(`${f.dest}/a`, "original");
    const dest = wrap(f.local, {
      listEntries: async () => {
        throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
      },
    });
    const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "failed");
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
  } finally {
    await f.cleanup();
  }
});

test("keep-both reserves names of incoming files too", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "first");
    await fs.writeFile(`${f.source}/a (2)`, "second");
    await fs.writeFile(`${f.dest}/a`, "original");
    const result = await harness(f.local, f.local, "keepBoth").run(f.source, f.dest, ["a", "a (2)"]);
    assert.equal(result.state, "completed");
    assert.equal(await fs.readFile(`${f.dest}/a (2)`, "utf8"), "second");
    assert.equal(await fs.readFile(`${f.dest}/a (3)`, "utf8"), "first");
  } finally {
    await f.cleanup();
  }
});

test("metadata timeout during enumeration retries without losing files", async () => {
  const f = await fixture();
  try {
    await fs.mkdir(`${f.source}/folder`);
    await fs.writeFile(`${f.source}/folder/a`, "data");
    let calls = 0;
    const source = wrap(f.local, {
      listEntries: async (p) => {
        if (++calls === 1) throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        return f.local.listEntries(p);
      },
    });
    const result = await harness(source, f.local).run(f.source, f.dest, ["folder"]);
    assert.equal(result.state, "completed");
    assert.equal(result.totalFiles, 1);
  } finally {
    await f.cleanup();
  }
});

for (const [reason, failure] of [
  ["refused", Object.assign(new Error("connect ECONNREFUSED (control socket)"), { code: "ECONNREFUSED" })],
  ["unexpectedly closed", new Error("Server sent FIN packet unexpectedly, closing connection.")],
] as const) {
  test(`a ${reason} replacement connection retries after the server returns`, async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, "replacement");
      await fs.writeFile(`${f.dest}/a`, "original");
      let attempts = 0;
      const dest = wrap(f.local, {
        createWriteStream: async (p, mode, options) => {
          if (++attempts === 1) {
            assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
            throw failure;
          }
          return f.local.createWriteStream(p, mode, options);
        },
      });
      const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
      assert.equal(result.state, "completed");
      assert.equal(attempts, 2);
      assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "replacement");
      assert.deepEqual(await fs.readdir(f.dest), ["a"]);
    } finally {
      await f.cleanup();
    }
  });
}

test("a prematurely closed data stream retries without replacing the original early", async () => {
  const f = await fixture();
  try {
    const payload = randomBytes(128 * 1024);
    await fs.writeFile(`${f.source}/a`, payload);
    await fs.writeFile(`${f.dest}/a`, "original");
    let attempts = 0;
    const dest = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
        if (++attempts === 1) {
          // A dropped FTP(S) data socket can close without emitting an error;
          // pipeline reports ERR_STREAM_PREMATURE_CLOSE rather than ECONNRESET.
          return new Writable({
            write() {
              this.destroy();
            },
          });
        }
        return f.local.createWriteStream(p, mode, options);
      },
    });
    const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(attempts, 2);
    assert.equal(result.doneBytes, payload.length);
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
    assert.deepEqual(await fs.readdir(f.dest), ["a"]);
  } finally {
    await f.cleanup();
  }
});

test("jobs sharing a session run within one connection budget", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "data");
    let active = 0;
    let peak = 0;
    const dest = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        active++;
        peak = Math.max(active, peak);
        await new Promise((r) => setTimeout(r, 25));
        const stream = await f.local.createWriteStream(p, mode, options);
        stream.once("close", () => active--);
        return stream;
      },
    });
    const h = harness(f.local, dest);
    const results = await Promise.all([h.run(f.source, `${f.dest}/one`, ["a"]), h.run(f.source, `${f.dest}/two`, ["a"])]);
    assert(results.every((r) => r.state === "completed"));
    assert.equal(peak, 1);
  } finally {
    await f.cleanup();
  }
});

test("pause mid-file resumes from the confirmed offset without a second keep-both name", async () => {
  const f = await fixture();
  try {
    const payload = Buffer.alloc(CHUNK * 2 + 99, 27);
    await fs.writeFile(`${f.source}/a`, payload);
    let paused = false;
    const starts: number[] = [];
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        starts.push(options?.start ?? 0);
        const read = await f.local.createReadStream(p, options);
        if (starts.length > 1 || paused) return read;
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
                setTimeout(() => h.queue.resume(id), 20);
                break;
              }
            }
          })(),
        );
      },
    });
    const h = harness(source, f.local);
    const result = await h.run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(result.doneBytes, payload.length);
    assert.equal(starts[0], 0);
    assert(starts.length >= 2 && starts[1] > 0, "resume starts at the confirmed offset");
    assert.deepEqual(await fs.readdir(f.dest), ["a"], "a paused retry must not allocate a keep-both name");
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
  } finally {
    await f.cleanup();
  }
});

test("cancel mid-file cleans staging and leaves old destination intact", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, Buffer.alloc(CHUNK * 2, 27));
    await fs.writeFile(`${f.dest}/a`, "original");
    let canceled = false;
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        const read = await f.local.createReadStream(p, options);
        if (canceled) return read;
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
    const h = harness(source, f.local);
    const result = await h.run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "canceled");
    assert.equal(result.doneBytes, 0);
    assert.deepEqual(await fs.readdir(f.dest), ["a"]);
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
  } finally {
    await f.cleanup();
  }
});

test("ambiguous rename is reported once, without deleting or retrying destination", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "new content");
    await fs.writeFile(`${f.dest}/a`, "old");
    let calls = 0;
    const dest = wrap(f.local, {
      renameReplacing: async (from, to) => {
        calls++;
        await f.local.renameReplacing(from, to);
        throw Object.assign(new Error("No response"), { code: "ETIMEDOUT" });
      },
    });
    const result = await harness(f.local, dest).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "failed");
    assert.equal(calls, 1);
    assert.match(result.errors[0].message, /Could not confirm/);
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "new content");
  } finally {
    await f.cleanup();
  }
});

test("destination folder symlinks are not followed during recursive copies", async () => {
  const f = await fixture();
  try {
    await fs.mkdir(`${f.source}/tree`);
    await fs.writeFile(`${f.source}/tree/a`, "new");
    await fs.mkdir(`${f.root}/outside`);
    await fs.symlink(`${f.root}/outside`, `${f.dest}/tree`, "junction");
    const result = await harness(f.local, f.local).run(f.source, f.dest, ["tree"]);
    assert.equal(result.state, "failed");
    assert.deepEqual(await fs.readdir(`${f.root}/outside`), []);
  } finally {
    await f.cleanup();
  }
});

test("FTP timestamp verification uses a consistent precise baseline", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "data");
    const stat = await f.local.statOrNull(`${f.source}/a`);
    let calls = 0;
    const source = wrap(f.local, {
      statOrNull: async (p) => {
        const st = await f.local.statOrNull(p);
        return st ? { ...st, mtimeMs: 0 } : st;
      },
      fileVersion: async () => {
        calls++;
        return { size: 4, mtimeMs: stat!.mtimeMs };
      },
    });
    const result = await harness(source, f.local).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "completed");
    assert.equal(calls, 2);
    assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "data");
  } finally {
    await f.cleanup();
  }
});

test("small-file reads are bounded to the enumerated size", async () => {
  const f = await fixture();
  try {
    const payload = Buffer.alloc(4096, 3);
    await fs.writeFile(`${f.source}/a`, payload);
    const ends: (number | undefined)[] = [];
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        ends.push(options?.end);
        return f.local.createReadStream(p, options);
      },
    });
    const result = await harness(source, f.local).run(f.source, f.dest, ["a"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.deepEqual(ends, [payload.length - 1]);
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
  } finally {
    await f.cleanup();
  }
});

test(
  "a worker starts the next file before the previous commit finishes",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, Buffer.alloc(4096, 1));
      await fs.writeFile(`${f.source}/b`, Buffer.alloc(4096, 2));
      let commits = 0;
      let writes = 0;
      let releaseFirstCommit: (() => void) | null = null;
      const secondWriteStarted = new Promise<void>((resolve) => {
        releaseFirstCommit = resolve;
      });
      const dest = wrap(f.local, {
        setMeta: async (p, meta) => {
          if (commits++ === 0) await secondWriteStarted;
          return f.local.setMeta(p, meta);
        },
        createWriteStream: async (p, mode, options) => {
          const stream = await f.local.createWriteStream(p, mode, options);
          if (++writes === 2) releaseFirstCommit?.();
          return stream;
        },
      });
      const h = harness(f.local, dest, "replace", undefined, 1);
      const result = await h.run(f.source, f.dest, ["a", "b"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.doneFiles, 2);
      assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "b"]);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 5000 },
);

for (const verification of ["metadata", "sha256"] as const) {
  test(
    `${verification}: same-session copies do not deadlock the shared channel pool`,
    async () => {
      const f = await fixture();
      try {
        await fs.writeFile(`${f.source}/a`, Buffer.alloc(4096, 1));
        await fs.writeFile(`${f.source}/b`, Buffer.alloc(4096, 2));
        const pooled = withChannelPool(f.local, 2);
        const waiters = new Map<string, (s: TransferJobSnapshot) => void>();
        const queue = new TransferQueue(
          { status: () => "connected", transferConcurrency: () => 1 } as unknown as SessionManager,
          {
            onUpdate: () => {},
            onConflict: (p) => queue.resolveConflict(p.jobId, "replace", true),
            record: (s) => waiters.get(s.id)?.(s),
          },
          1,
          () => pooled,
        );
        const id = queue.enqueue({
          verification,
          from: { kind: "sftp", sessionId: "same" },
          to: { kind: "sftp", sessionId: "same" },
          sourceBase: f.source,
          destDir: f.dest,
          names: ["a", "b"],
        });
        const result = await new Promise<TransferJobSnapshot>((resolve) => waiters.set(id, resolve));
        assert.equal(result.state, "completed", JSON.stringify(result.errors));
        assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "b"]);
      } finally {
        await f.cleanup();
      }
    },
    { timeout: 5000 },
  );
}

test(
  "remote-to-remote transfers report live progress and complete",
  async () => {
    const f = await fixture();
    try {
      const payload = Buffer.alloc(CHUNK / 2, 41);
      await fs.writeFile(`${f.source}/a`, payload);
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          const read = await f.local.createReadStream(p, options);
          return Readable.from(
            (async function* () {
              for await (const chunk of read) {
                yield chunk;
                await new Promise((r) => setTimeout(r, 50));
              }
            })(),
          );
        },
      });
      const updates: TransferJobSnapshot[] = [];
      const h = remoteHarness(source, f.local, "replace", (s) => {
        if (s.state === "running") updates.push(s);
      });
      const result = await h.run(f.source, f.dest, ["a"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.doneBytes, payload.length);
      assert(
        updates.some((s) => s.doneBytes > 0 && s.doneBytes < s.totalBytes),
        "expected progress before the remote-to-remote file finished",
      );
      assert(result.speedStats.averageBytesPerSec > 0, "expected an average speed after a paced transfer");
      assert(result.speedStats.medianBytesPerSec > 0, "expected a median speed after a paced transfer");
      assert(result.speedStats.recentAverageBytesPerSec > 0, "expected a recent average speed after a paced transfer");
      assert(result.speedHistory.length >= 2, "expected speed history for the graph");
      assert(
        result.speedHistory.some((point) => point.bytesPerSec > 0),
        "expected the speed graph to show measured throughput",
      );
      assert(result.items[0]?.speedHistory.length >= 2, "expected per-item speed history for the graph");
      assert(typeof result.finishedAt === "number", "expected a stable finish time for completed jobs");
      assert(result.finishedAt >= result.startedAt, "expected the finish time to follow the start time");
      assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
      assert(!(await fs.readdir(f.dest)).some((name) => name.endsWith(".crane-part")));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "remote-to-remote cancel mid-file cleans destination staging and keeps the original",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, Buffer.alloc(CHUNK * 2, 27));
      await fs.writeFile(`${f.dest}/a`, "original");
      let canceled = false;
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          const read = await f.local.createReadStream(p, options);
          if (canceled) return read;
          canceled = true;
          return Readable.from(
            (async function* () {
              let emitted = 0;
              for await (const chunk of read) {
                emitted += chunk.length;
                yield chunk;
                if (emitted >= CHUNK / 2) {
                  h.queue.cancel(h.queue.snapshots()[0].id);
                  break;
                }
              }
            })(),
          );
        },
      });
      const h = remoteHarness(source, f.local);
      const result = await h.run(f.source, f.dest, ["a"]);
      assert.equal(result.state, "canceled");
      assert.equal(result.doneBytes, 0);
      assert.deepEqual(await fs.readdir(f.dest), ["a"]);
      assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
      assert(!(await fs.readdir(f.dest)).some((name) => name.endsWith(".crane-part")));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "remote-to-remote conflicts keep both files",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, "new");
      await fs.writeFile(`${f.dest}/a`, "original");
      const result = await remoteHarness(f.local, f.local, "keepBoth").run(f.source, f.dest, ["a"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "a (2)"]);
      assert.equal(await fs.readFile(`${f.dest}/a`, "utf8"), "original");
      assert.equal(await fs.readFile(`${f.dest}/a (2)`, "utf8"), "new");
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "remote-to-remote cancel stops conflict detection instead of scanning every folder",
  async () => {
    const f = await fixture();
    try {
      for (const name of ["a", "b", "c"]) {
        await fs.mkdir(`${f.source}/tree/${name}`, { recursive: true });
        await fs.writeFile(`${f.source}/tree/${name}/file`, name);
        await fs.mkdir(`${f.dest}/tree/${name}`, { recursive: true });
      }
      let destLists = 0;
      const dest = wrap(f.local, {
        listEntries: async (p) => {
          destLists++;
          if (destLists === 3) h.queue.cancel(h.queue.snapshots()[0].id);
          return f.local.listEntries(p);
        },
      });
      const h = remoteHarness(f.local, dest);
      const result = await h.run(f.source, f.dest, ["tree"]);
      assert.equal(result.state, "canceled");
      assert.equal(destLists, 3, "conflict detection must stop at the cancellation point");
      assert.deepEqual(await fs.readdir(`${f.dest}/tree/a`), [], "no file may be copied after cancellation");
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "remote-to-remote cancel during scan reports partial progress and stops scanning",
  async () => {
    const f = await fixture();
    try {
      const first = Buffer.alloc(4096, 3);
      await fs.writeFile(`${f.source}/a`, first);
      for (const name of ["a", "b", "c"]) {
        await fs.mkdir(`${f.source}/tree/${name}`, { recursive: true });
        await fs.writeFile(`${f.source}/tree/${name}/file`, name);
      }
      let sourceLists = 0;
      const source = wrap(f.local, {
        listEntries: async (p) => {
          const entries = await f.local.listEntries(p);
          if (++sourceLists === 2) h.queue.cancel(h.queue.snapshots()[0].id);
          return entries;
        },
      });
      const updates: TransferJobSnapshot[] = [];
      const h = remoteHarness(source, f.local, "replace", (s) => updates.push(s));
      const result = await h.run(f.source, f.dest, ["a", "tree"]);
      assert.equal(result.state, "canceled");
      assert.equal(sourceLists, 2, "cancellation must stop the source scan");
      assert.equal(result.totalFiles, 1);
      assert.equal(result.totalBytes, first.length);
      assert.equal(result.doneBytes, 0);
      const canceled = updates.filter((s) => s.state === "canceled");
      assert(canceled.length > 0, "expected the transfer panel to receive a canceled update");
      assert.equal(canceled.at(-1)?.totalFiles, 1);
      assert.equal(canceled.at(-1)?.totalBytes, first.length);
      assert.deepEqual(await fs.readdir(f.dest), []);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "remote-to-remote cancel after a completed file reports partial byte progress",
  async () => {
    const f = await fixture();
    try {
      const first = Buffer.alloc(4096, 5);
      await fs.writeFile(`${f.source}/a`, first);
      await fs.writeFile(`${f.source}/b`, Buffer.alloc(CHUNK * 2, 6));
      let canceled = false;
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          const read = await f.local.createReadStream(p, options);
          if (!p.endsWith("/b") || canceled) return read;
          canceled = true;
          for (let i = 0; i < 500 && h.queue.snapshots()[0].doneFiles === 0; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          return Readable.from(
            (async function* () {
              let emitted = 0;
              for await (const chunk of read) {
                emitted += chunk.length;
                yield chunk;
                if (emitted >= CHUNK / 2) {
                  h.queue.cancel(h.queue.snapshots()[0].id);
                  break;
                }
              }
            })(),
          );
        },
      });
      const h = remoteHarness(source, f.local);
      const result = await h.run(f.source, f.dest, ["a", "b"]);
      assert.equal(result.state, "canceled");
      assert.equal(result.doneFiles, 1);
      assert.equal(result.doneBytes, first.length);
      assert.equal(result.totalFiles, 2);
      assert.equal(result.totalBytes, first.length + CHUNK * 2);
      assert.deepEqual(await fs.readFile(`${f.dest}/a`), first);
      assert.deepEqual(await fs.readdir(f.dest), ["a"]);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 30000 },
);

test(
  "retrying a canceled remote-to-remote transfer keeps completed files and finishes the rest",
  async () => {
    const f = await fixture();
    try {
      const first = Buffer.alloc(4096, 5);
      await fs.writeFile(`${f.source}/a`, first);
      await fs.writeFile(`${f.source}/b`, Buffer.alloc(CHUNK * 2, 6));
      let canceled = false;
      let firstReads = 0;
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          if (p.endsWith("/a")) firstReads++;
          const read = await f.local.createReadStream(p, options);
          if (!p.endsWith("/b") || canceled) return read;
          canceled = true;
          for (let i = 0; i < 500 && h.queue.snapshots()[0].doneFiles === 0; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          return Readable.from(
            (async function* () {
              let emitted = 0;
              for await (const chunk of read) {
                emitted += chunk.length;
                yield chunk;
                if (emitted >= CHUNK / 2) {
                  h.queue.cancel(h.queue.snapshots()[0].id);
                  break;
                }
              }
            })(),
          );
        },
      });
      const h = remoteHarness(source, f.local, "keepBoth");
      const canceledSnapshot = await h.run(f.source, f.dest, ["a", "b"]);
      assert.equal(canceledSnapshot.state, "canceled");
      assert.equal(canceledSnapshot.doneFiles, 1);
      assert.equal(firstReads, 1);

      const id = h.queue.snapshots()[0].id;
      h.queue.retry(id);
      let retried: TransferJobSnapshot | undefined;
      for (let i = 0; i < 1500; i++) {
        const snapshot = h.queue.snapshots()[0];
        if (snapshot.state === "completed" || snapshot.state === "failed") {
          retried = snapshot;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert(retried, "retry did not settle");
      assert.equal(retried.state, "completed", JSON.stringify(retried.errors));
      assert.equal(retried.doneFiles, 2);
      assert.equal(retried.doneBytes, first.length + CHUNK * 2);
      assert.equal(firstReads, 1, "the retry must not read a file it already completed");
      assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "b"], "retry must not duplicate completed files");
      assert(!(await fs.readdir(f.dest)).some((name) => name.endsWith(".crane-part")));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 30000 },
);

test(
  "retry copies a completed file again when the source changed after cancel",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, Buffer.alloc(4096, 5));
      await fs.writeFile(`${f.source}/b`, Buffer.alloc(CHUNK * 2, 6));
      let canceled = false;
      let firstReads = 0;
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          if (p.endsWith("/a")) firstReads++;
          const read = await f.local.createReadStream(p, options);
          if (!p.endsWith("/b") || canceled) return read;
          canceled = true;
          for (let i = 0; i < 500 && h.queue.snapshots()[0].doneFiles === 0; i++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          return Readable.from(
            (async function* () {
              let emitted = 0;
              for await (const chunk of read) {
                emitted += chunk.length;
                yield chunk;
                if (emitted >= CHUNK / 2) {
                  h.queue.cancel(h.queue.snapshots()[0].id);
                  break;
                }
              }
            })(),
          );
        },
      });
      const h = remoteHarness(source, f.local);
      const canceledSnapshot = await h.run(f.source, f.dest, ["a", "b"]);
      assert.equal(canceledSnapshot.state, "canceled");
      assert.equal(canceledSnapshot.doneFiles, 1);

      const updated = Buffer.alloc(8192, 7);
      await fs.writeFile(`${f.source}/a`, updated);

      h.queue.retry(h.queue.snapshots()[0].id);
      let retried: TransferJobSnapshot | undefined;
      for (let i = 0; i < 1500; i++) {
        const snapshot = h.queue.snapshots()[0];
        if (snapshot.state === "completed" || snapshot.state === "failed") {
          retried = snapshot;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert(retried, "retry did not settle");
      assert.equal(retried.state, "completed", JSON.stringify(retried.errors));
      assert.equal(firstReads, 2, "a changed source must be copied again");
      assert.deepEqual(await fs.readFile(`${f.dest}/a`), updated);
      assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "b"]);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 30000 },
);

test(
  "remote-to-remote partial failure keeps completed files and removes staging",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/bad`, Buffer.alloc(4096, 8));
      await fs.writeFile(`${f.source}/good`, Buffer.alloc(8192, 7));
      const source = wrap(f.local, {
        createReadStream: async (p, options) =>
          p.endsWith("/bad")
            ? Readable.from(
                (async function* () {
                  yield Buffer.alloc(2048);
                  await new Promise((r) => setTimeout(r, 20));
                  throw new Error("Remote read failed");
                })(),
              )
            : f.local.createReadStream(p, options),
      });
      const result = await remoteHarness(source, f.local).run(f.source, f.dest, ["good", "bad"]);
      assert.equal(result.state, "failed");
      assert.equal(result.doneFiles, 1);
      assert.equal(result.doneBytes, 8192, "the failed file's rolled-back bytes must not count");
      assert.deepEqual((await fs.readdir(f.dest)).sort(), ["good"]);
      assert(!(await fs.readdir(f.dest)).some((name) => name.endsWith(".crane-part")));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "running jobs are re-broadcast with live true-counter progress",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a`, Buffer.alloc(8 * 1024 * 1024, 33));
      const source = wrap(f.local, {
        createReadStream: async () =>
          Readable.from(
            (async function* () {
              for (let i = 0; i < 16; i++) {
                yield Buffer.alloc(512 * 1024, 33);
                await new Promise((r) => setTimeout(r, 50));
              }
            })(),
          ),
      });
      const updates: TransferJobSnapshot[] = [];
      const h = harness(source, f.local, "replace", (s) => {
        if (s.state === "running") updates.push(s);
      });
      const result = await h.run(f.source, f.dest, ["a"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      const deltas = updates.slice(1).map((s, i) => s.doneBytes - updates[i].doneBytes);
      assert(
        deltas.some((d) => d > 0 && d < CHUNK),
        "expected progress steps smaller than one 8 MiB chunk",
      );
      const atTotal = updates.filter((s) => s.doneBytes >= s.totalBytes).length;
      assert(atTotal <= 2, `bar sat at 100% for ${atTotal} ticks while bytes remained`);
      assert(updates.length - atTotal >= 3, "expected mostly partial progress");
      const record = h.records[0];
      assert.equal(record.doneBytes, result.totalBytes);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test("pausing one item holds its files while the rest of the job continues", async () => {
  const f = await fixture();
  try {
    const payload = Buffer.alloc(CHUNK * 2, 27);
    await fs.writeFile(`${f.source}/a`, payload);
    await fs.writeFile(`${f.source}/b`, Buffer.alloc(4096, 5));
    let paused = false;
    const aStarts: number[] = [];
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        const read = await f.local.createReadStream(p, options);
        if (!p.endsWith("/a")) return read;
        aStarts.push(options?.start ?? 0);
        if (paused) return read;
        paused = true;
        return Readable.from(
          (async function* () {
            let emitted = 0;
            for await (const chunk of read) {
              emitted += chunk.length;
              yield chunk;
              if (emitted >= CHUNK) {
                const job = h.queue.snapshots()[0];
                h.queue.pauseItem(job.id, "a");
                break;
              }
            }
          })(),
        );
      },
    });
    let progressedWhilePaused = false;
    let resumed = false;
    const h = harness(
      source,
      f.local,
      "replace",
      (snapshot) => {
        const a = snapshot.items.find((item) => item.name === "a");
        const b = snapshot.items.find((item) => item.name === "b");
        if (a?.state === "paused" && b?.state === "completed") progressedWhilePaused = true;
        if (progressedWhilePaused && !resumed) {
          resumed = true;
          h.queue.resumeItem(snapshot.id, "a");
        }
      },
      1,
    );
    const result = await h.run(f.source, f.dest, ["a", "b"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert(progressedWhilePaused, "b must finish while a is paused");
    assert.equal(result.items.find((item) => item.name === "a")?.state, "completed");
    assert.equal(result.items.find((item) => item.name === "b")?.state, "completed");
    assert(aStarts.length >= 2 && aStarts[1] > 0, "the paused item resumes from its checkpoint");
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload);
    assert.deepEqual(await fs.readFile(`${f.dest}/b`), Buffer.alloc(4096, 5));
  } finally {
    await f.cleanup();
  }
});

test("canceling one item stops its files without canceling the job", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, Buffer.alloc(CHUNK * 2, 27));
    await fs.writeFile(`${f.source}/b`, Buffer.alloc(4096, 5));
    let canceled = false;
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        const read = await f.local.createReadStream(p, options);
        if (!p.endsWith("/a") || canceled) return read;
        canceled = true;
        return Readable.from(
          (async function* () {
            let emitted = 0;
            for await (const chunk of read) {
              emitted += chunk.length;
              yield chunk;
              if (emitted >= CHUNK) {
                const job = h.queue.snapshots()[0];
                h.queue.cancelItem(job.id, "a");
                break;
              }
            }
          })(),
        );
      },
    });
    const h = harness(source, f.local, "replace", undefined, 1);
    const result = await h.run(f.source, f.dest, ["a", "b"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(result.errors.length, 0, "a canceled item must not fail the job");
    assert.equal(result.items.find((item) => item.name === "a")?.state, "canceled");
    assert.equal(result.items.find((item) => item.name === "b")?.state, "completed");
    assert.deepEqual(await fs.readdir(f.dest), ["b"]);
    assert.deepEqual(await fs.readFile(`${f.dest}/b`), Buffer.alloc(4096, 5));
  } finally {
    await f.cleanup();
  }
});

/** One slot for large files, held by `a` until `release`, so the next large file waits for it. */
async function heldLargeSlot(names: string[]): Promise<{
  f: Awaited<ReturnType<typeof fixture>>;
  h: ReturnType<typeof harness>;
  payload: (name: string) => Buffer;
  /** Names in the order the queue opened them for reading. */
  opened: string[];
  release: () => void;
}> {
  const f = await fixture();
  const payload = (name: string): Buffer => Buffer.alloc(1024 * 1024, name);
  for (const name of names) await fs.writeFile(`${f.source}/${name}`, payload(name));
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const opened: string[] = [];
  const source = wrap(f.local, {
    createReadStream: async (p, options) => {
      const name = p.slice(p.lastIndexOf("/") + 1);
      opened.push(name);
      if (name === "a") await held;
      return f.local.createReadStream(p, options);
    },
  });
  return { f, h: harness(source, f.local, "replace", undefined, 1), payload, opened, release };
}

test("canceling an item that waits for a large-file slot leaves its destination alone", async () => {
  const { f, h, payload, opened, release } = await heldLargeSlot(["a", "b"]);
  try {
    await fs.writeFile(`${f.dest}/b`, "existing");
    const done = h.run(f.source, f.dest, ["a", "b"]);
    await waitUntil(() => opened.length === 1, "a holds the slot");
    h.queue.cancelItem(h.queue.snapshots()[0].id, "b");
    release();
    const result = await done;
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.deepEqual(opened, ["a"], "the canceled file must never be read");
    assert.equal(await fs.readFile(`${f.dest}/b`, "utf8"), "existing");
    assert.deepEqual(await fs.readFile(`${f.dest}/a`), payload("a"));
    assert.deepEqual((await fs.readdir(f.dest)).sort(), ["a", "b"]);
    const b = result.items.find((item) => item.name === "b");
    assert.equal(b?.state, "canceled");
    assert.deepEqual([b?.doneFiles, b?.skippedFiles, b?.doneBytes], [0, 1, 0]);
    assert.deepEqual([result.doneFiles, result.skippedFiles], [1, 1]);
  } finally {
    release();
    await f.cleanup();
  }
});

test("pausing an item that waits for a large-file slot gives the slot to the next file", async () => {
  const { f, h, payload, opened, release } = await heldLargeSlot(["a", "b", "c"]);
  try {
    const done = h.run(f.source, f.dest, ["a", "b", "c"]);
    await waitUntil(() => opened.length === 1, "a holds the slot");
    const { id } = h.queue.snapshots()[0];
    const stateOf = (name: string): string | undefined =>
      h.queue.snapshots()[0].items.find((item) => item.name === name)?.state;
    h.queue.pauseItem(id, "b");
    release();
    await waitUntil(() => stateOf("c") === "completed", "c finishes while b is paused");
    assert.deepEqual(opened, ["a", "c"], "the paused file must not be read");
    assert.equal(stateOf("b"), "paused");
    h.queue.resumeItem(id, "b");
    const result = await done;
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.deepEqual([result.doneFiles, result.skippedFiles], [3, 0]);
    for (const name of ["a", "b", "c"]) assert.deepEqual(await fs.readFile(`${f.dest}/${name}`), payload(name));
  } finally {
    release();
    await f.cleanup();
  }
});

test("pausing a job holds the files that wait for a large-file slot", async () => {
  const { f, h, payload, opened, release } = await heldLargeSlot(["a", "b"]);
  try {
    const done = h.run(f.source, f.dest, ["a", "b"]);
    await waitUntil(() => opened.length === 1, "a holds the slot");
    const { id } = h.queue.snapshots()[0];
    h.queue.pause(id);
    release();
    // The pause frees the slot; give a file that wrongly takes it time to start.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(opened, ["a"], "nothing may be read while the job is paused");
    assert.equal(await f.local.statOrNull(`${f.dest}/b`), null);
    h.queue.resume(id);
    const result = await done;
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.deepEqual([result.doneFiles, result.skippedFiles], [2, 0]);
    for (const name of ["a", "b"]) assert.deepEqual(await fs.readFile(`${f.dest}/${name}`), payload(name));
  } finally {
    release();
    await f.cleanup();
  }
});

test("reports a separate snapshot with its own stats for each selected item", async () => {
  const f = await fixture();
  try {
    const single = Buffer.alloc(4096, 1);
    const inside = [Buffer.alloc(2048, 2), Buffer.alloc(3072, 3)];
    await fs.writeFile(`${f.source}/single.bin`, single);
    await fs.mkdir(`${f.source}/tree`);
    await fs.writeFile(`${f.source}/tree/a.bin`, inside[0]);
    await fs.writeFile(`${f.source}/tree/b.bin`, inside[1]);
    const result = await harness(f.local, f.local).run(f.source, f.dest, ["single.bin", "tree"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(result.items.length, 2, "one row per selected item");

    const [file, folder] = result.items;
    assert.equal(file.name, "single.bin");
    assert.equal(file.state, "completed");
    assert.equal(file.totalFiles, 1);
    assert.equal(file.totalBytes, single.length);
    assert.equal(file.doneBytes, single.length);
    assert.equal(typeof file.startedAt, "number");
    assert.equal(typeof file.finishedAt, "number");

    assert.equal(folder.name, "tree");
    assert.equal(folder.state, "completed");
    assert.equal(folder.totalFiles, 2);
    assert.equal(folder.totalBytes, inside[0].length + inside[1].length);
    assert.equal(folder.doneBytes, folder.totalBytes, "folder progress sums the files beneath it");

    assert.equal(
      result.items.reduce((sum, item) => sum + item.totalBytes, 0),
      result.totalBytes,
      "item totals add up to the job total",
    );
  } finally {
    await f.cleanup();
  }
});

test("SHA-256 rejects same-size corruption before replacement; metadata mode cannot detect it", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/file`, "correct bytes");
    await fs.writeFile(`${f.dest}/file`, "original");
    const corrupt = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        const dst = await f.local.createWriteStream(p, mode, options);
        const write = dst._write.bind(dst);
        dst._write = (chunk, encoding, cb) => write(Buffer.alloc(chunk.length, 120), encoding, cb);
        return dst;
      },
    });
    const legacy = await harness(f.local, corrupt).run(f.source, f.dest, ["file"]);
    assert.equal(legacy.state, "completed");
    assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "xxxxxxxxxxxxx");
    await fs.writeFile(`${f.dest}/file`, "original");
    const result = await harness(f.local, corrupt, "replace", undefined, 1, "sha256").run(f.source, f.dest, ["file"]);
    assert.equal(result.state, "failed");
    assert.match(result.errors[0].message, /SHA-256 mismatch/);
    assert.equal(result.doneFiles, 0);
    assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
    assert.deepEqual(await fs.readdir(f.dest), ["file"]);
  } finally {
    await f.cleanup();
  }
});

for (const size of [0, 27, CHUNK * 2 + 17]) {
  test(`SHA-256 verifies ${size} bytes with honest progress and deferred metadata`, async () => {
    const f = await fixture();
    try {
      const data = Buffer.alloc(size, 37);
      await fs.writeFile(`${f.source}/file`, data, { mode: 0o400 });
      let readBack = false;
      let metaAfterRead = false;
      const dest = wrap(f.local, {
        writesMeta: true,
        createWriteStream: async (p, mode, options) => {
          assert.equal(mode, 0o600, "staging remains readable before final metadata");
          assert.equal(options?.meta, undefined);
          return f.local.createWriteStream(p, mode, options);
        },
        createReadStream: async (p, options) => {
          readBack = true;
          return f.local.createReadStream(p, options);
        },
        setMeta: async (p, meta) => {
          metaAfterRead = readBack;
          await f.local.setMeta(p, meta);
        },
      });
      let sawVerification = false;
      const result = await harness(
        f.local,
        dest,
        "replace",
        (s) => {
          if (s.verifyingFiles?.length) {
            sawVerification = true;
            assert.equal(s.state, "running");
            assert.equal(s.doneFiles, 0);
            assert.equal(s.items[0].doneFiles, 0);
            assert.equal(s.doneBytes, size);
            assert.equal(s.verifyingFiles[0].totalBytes, size * 2);
            assert(s.verifyingFiles[0].checkedBytes <= size * 2);
          }
        },
        1,
        "sha256",
      ).run(f.source, f.dest, ["file"]);
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.verification, "sha256");
      assert.equal(result.doneBytes, size);
      assert.equal(result.doneFiles, 1);
      assert(sawVerification && metaAfterRead);
      assert.deepEqual(await fs.readFile(`${f.dest}/file`), data);
      assert.equal((await fs.stat(`${f.dest}/file`)).mode & 0o777, isWindows ? 0o444 : 0o400);
    } finally {
      await f.cleanup();
    }
  });
}

for (const fault of ["source-change", "read-denied", "short-read", "oversized-read", "read-error"] as const) {
  test(`SHA-256 ${fault} preserves destination without fallback`, async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/file`, "correct bytes");
      await fs.writeFile(`${f.dest}/file`, "original");
      let sourceReads = 0;
      const source = wrap(f.local, {
        createReadStream: async (p, options) => {
          if (++sourceReads === 2 && fault === "source-change") await fs.utimes(p, 1, 1);
          return f.local.createReadStream(p, options);
        },
      });
      const dest = wrap(f.local, {
        createReadStream: async (p, options) => {
          if (fault === "read-denied") throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
          if (fault === "short-read") return Readable.from([Buffer.alloc(12)]);
          if (fault === "oversized-read") return Readable.from([Buffer.alloc(14)]);
          if (fault === "read-error") throw new Error("Injected disk read error");
          return f.local.createReadStream(p, options);
        },
      });
      const result = await harness(source, dest, "replace", undefined, 1, "sha256").run(f.source, f.dest, ["file"]);
      assert.equal(result.state, "failed", fault);
      assert.equal(result.doneFiles, 0);
      assert.equal(sourceReads, 2, "integrity/read failures must not automatically recopy");
      assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
      if (fault === "read-denied") assert.match(result.errors[0].message, /requires read permission/);
      assert.deepEqual(await fs.readdir(f.dest), ["file"]);
    } finally {
      await f.cleanup();
    }
  });
}

for (const control of ["pause", "pauseItem", "cancel", "cancelItem", "shutdown"] as const) {
  test(`SHA-256 ${control} during destination digest cannot commit and resume rehashes from zero`, async () => {
    const f = await fixture();
    try {
      const data = Buffer.alloc(CHUNK * 2 + 17, 37);
      await fs.writeFile(`${f.source}/file`, data);
      await fs.writeFile(`${f.dest}/file`, "original");
      let reads = 0;
      let acted = false;
      let released!: () => void;
      const atRead = new Promise<void>((resolve) => (released = resolve));
      const dest = wrap(f.local, {
        createReadStream: async (p, options) => {
          reads++;
          assert.equal(options?.start, undefined, "every digest starts at byte zero");
          if (reads > 1) return f.local.createReadStream(p, options);
          const stream = new Readable({
            read() {
              /* Deliberately stalled for cancellation/timeout coverage. */
            },
          });
          stream.push(data.subarray(0, 1024));
          stream.once("close", released);
          return stream;
        },
      });
      const h = harness(
        f.local,
        dest,
        "replace",
        (s, q) => {
          if (!acted && (s.verifyingFiles?.[0]?.checkedBytes ?? 0) > data.length) {
            acted = true;
            if (control === "shutdown") void q.shutdown();
            else if (control === "pauseItem" || control === "cancelItem") q[control](s.id, "file");
            else q[control](s.id);
            if (control === "pause" || control === "pauseItem")
              void (async () => {
                await atRead;
                assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
                if (control === "pause") q.resume(s.id);
                else q.resumeItem(s.id, "file");
              })();
          }
        },
        1,
        "sha256",
      );
      const result = await h.run(f.source, f.dest, ["file"]);
      assert(acted);
      if (control === "pause" || control === "pauseItem") {
        assert.equal(result.state, "completed", JSON.stringify(result.errors));
        assert.equal(result.doneBytes, data.length);
        assert.equal(reads, 2);
        assert.deepEqual(await fs.readFile(`${f.dest}/file`), data);
      } else {
        assert.equal(result.state, "canceled");
        assert.equal(result.doneFiles, 0);
        assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
      }
      assert.deepEqual(await fs.readdir(f.dest), ["file"]);
    } finally {
      await f.cleanup();
    }
  });
}

test("SHA-256 retry retains enqueued mode and replaces corrupted staging with fresh content", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/file`, "correct bytes");
    await fs.writeFile(`${f.dest}/file`, "original");
    let enabled = true;
    let corrupt = true;
    const requests: string[] = [];
    let recorded!: (s: TransferJobSnapshot) => void;
    const dest = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        requests.push(p);
        const stream = await f.local.createWriteStream(p, mode, options);
        if (corrupt) {
          const write = stream._write.bind(stream);
          stream._write = (chunk, encoding, cb) => write(Buffer.alloc(chunk.length, 120), encoding, cb);
        }
        return stream;
      },
    });
    const q = new TransferQueue(
      sessions,
      {
        onUpdate: () => {},
        onConflict: (p) => q.resolveConflict(p.jobId, "replace", true),
        record: (s) => recorded(s),
      },
      1,
      (_s, ref) => (ref.kind === "local" ? f.local : dest),
      () => ({ verification: enabled ? "sha256" : "metadata" }),
    );
    const first = new Promise<TransferJobSnapshot>((resolve) => (recorded = resolve));
    const id = q.enqueue({
      from: { kind: "local" },
      to: { kind: "sftp", sessionId: "test" },
      sourceBase: f.source,
      destDir: f.dest,
      names: ["file"],
    });
    enabled = false;
    assert.equal((await first).state, "failed");
    corrupt = false;
    const second = new Promise<TransferJobSnapshot>((resolve) => (recorded = resolve));
    q.retry(id);
    const result = await second;
    assert.equal(result.state, "completed");
    assert.equal(result.verification, "sha256");
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0], requests[1]);
    assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "correct bytes");
  } finally {
    await f.cleanup();
  }
});

for (const fault of ["stall", "acquire-stall", "connection-reset"] as const) {
  test(`SHA-256 ${fault} during read-back is bounded and preserves old destination until success`, async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/file`, "correct bytes");
      await fs.writeFile(`${f.dest}/file`, "original");
      let reads = 0;
      let closed = false;
      const dest = wrap(f.local, {
        createReadStream: async (p, options) => {
          reads++;
          assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
          if (fault === "connection-reset") {
            if (reads === 1) throw Object.assign(new Error("Injected connection reset"), { code: "ECONNRESET" });
            return f.local.createReadStream(p, options);
          }
          if (fault === "acquire-stall") return new Promise(() => {});
          const stream = new Readable({
            read() {
              /* Deliberately stalled for cancellation/timeout coverage. */
            },
          });
          stream.once("close", () => (closed = true));
          return stream;
        },
      });
      const result = await harness(f.local, dest, "replace", undefined, 1, "sha256", {
        stallTimeoutMs: 40,
        maxChannelRetries: fault === "connection-reset" ? 1 : 0,
      }).run(f.source, f.dest, ["file"]);
      assert.equal(result.state, fault === "connection-reset" ? "completed" : "failed", JSON.stringify(result.errors));
      if (fault === "connection-reset") assert.equal(reads, 2);
      else {
        assert.match(result.errors[0].message, /stalled/);
        if (fault === "stall") assert(closed);
        assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
      }
    } finally {
      await f.cleanup();
    }
  });
}

test("SHA-256 hashes the complete resumed file and rejects corruption before its checkpoint", async () => {
  const f = await fixture();
  try {
    const payload = Buffer.alloc(CHUNK * 2 + 17, 37);
    await fs.writeFile(`${f.source}/file`, payload);
    await fs.writeFile(`${f.dest}/file`, "original");
    const starts: number[] = [];
    const source = wrap(f.local, {
      createReadStream: async (p, options) => {
        if (options?.end == null) return f.local.createReadStream(p, options);
        starts.push(options?.start ?? 0);
        if (starts.length > 1) return f.local.createReadStream(p, options);
        return Readable.from(
          (async function* () {
            yield payload.subarray(0, CHUNK);
            await new Promise((resolve) => setTimeout(resolve, 40));
            throw Object.assign(new Error("Injected reset"), { code: "ECONNRESET" });
          })(),
        );
      },
    });
    const dest = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        const dst = await f.local.createWriteStream(p, mode, options);
        if (!options?.start) {
          const write = dst._write.bind(dst);
          dst._write = (chunk, encoding, cb) => write(Buffer.alloc(chunk.length, 120), encoding, cb);
        }
        return dst;
      },
    });
    const result = await harness(source, dest, "replace", undefined, 1, "sha256").run(f.source, f.dest, ["file"]);
    assert(starts.length > 1 && starts[1] > 0, `expected a confirmed resume offset: ${starts}`);
    assert.equal(result.state, "failed");
    assert.match(result.errors[0].message, /SHA-256 mismatch/);
    assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "original");
  } finally {
    await f.cleanup();
  }
});

test("metadata mode retains its existing post-copy wait without a verification stall deadline", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/file`, "correct bytes");
    const dest = wrap(f.local, {
      setMeta: async (p, meta) => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        await f.local.setMeta(p, meta);
      },
    });
    const result = await harness(f.local, dest, "replace", undefined, 1, "metadata", {
      stallTimeoutMs: 40,
      maxChannelRetries: 0,
    }).run(f.source, f.dest, ["file"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(await fs.readFile(`${f.dest}/file`, "utf8"), "correct bytes");
  } finally {
    await f.cleanup();
  }
});

test("a job waiting for another job's session is shown as queued right away", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, "data");
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => (releaseFirst = resolve));
    let writes = 0;
    const dest = wrap(f.local, {
      createWriteStream: async (p, mode, options) => {
        if (++writes === 1) await firstHeld;
        return f.local.createWriteStream(p, mode, options);
      },
    });
    const updates: TransferJobSnapshot[] = [];
    const h = harness(f.local, dest, "replace", (s) => updates.push(s));
    const first = h.run(f.source, `${f.dest}/one`, ["a"]);
    const second = h.run(f.source, `${f.dest}/two`, ["a"]);
    const [firstId, secondId] = h.queue.snapshots().map((s) => s.id);
    assert.equal(updates.find((s) => s.id === secondId)?.state, "queued", "the waiting job must reach the transfer panel");
    assert.notEqual(updates.find((s) => s.id === firstId)?.state, "queued", "an uncontended job skips the queued state");
    releaseFirst();
    const results = await Promise.all([first, second]);
    assert(results.every((r) => r.state === "completed"));
  } finally {
    await f.cleanup();
  }
});

test("skipped conflict files leave the reported byte totals", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/a`, Buffer.alloc(64 * 1024, 1));
    await fs.writeFile(`${f.source}/b`, Buffer.alloc(4096, 2));
    await fs.writeFile(`${f.dest}/a`, "existing");
    const h = harness(f.local, f.local, "skip");
    const result = await h.run(f.source, f.dest, ["a", "b"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(result.totalBytes, 4096, "skipped bytes never move, so they are not owed");
    assert.equal(result.doneBytes, result.totalBytes);
    assert.equal(result.items.find((item) => item.name === "a")?.totalBytes, 0);
    assert.equal(result.items.find((item) => item.name === "a")?.state, "skipped");
  } finally {
    await f.cleanup();
  }
});

// --- Speed limit wiring -----------------------------------------------------

function recordingLimiter(rate = 1e12): {
  limiter: TransferRateLimiter;
  charged: () => number;
} {
  const limiter = new TransferRateLimiter();
  limiter.setRate(rate);
  let charged = 0;
  const original = limiter.acquire.bind(limiter);
  limiter.acquire = (bytes, signal) => {
    charged += bytes;
    return original(bytes, signal);
  };
  return { limiter, charged: () => charged };
}

function limitedQueue(
  endpoint: TransferEndpoint,
  limiter: TransferRateLimiter,
  options: TransferQueueOptions = {},
  concurrency = 3,
  onUpdate?: (snapshot: TransferJobSnapshot) => void,
): {
  queue: TransferQueue;
  start: (request: Omit<TransferRequest, "verification">) => { id: string; done: Promise<TransferJobSnapshot> };
  run: (request: Omit<TransferRequest, "verification">) => Promise<TransferJobSnapshot>;
} {
  const waiters = new Map<string, (snapshot: TransferJobSnapshot) => void>();
  const queue = new TransferQueue(
    sessions,
    {
      onUpdate: (snapshot) => onUpdate?.(snapshot),
      onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
      record: (snapshot) => waiters.get(snapshot.id)?.(snapshot),
    },
    concurrency,
    () => endpoint,
    () => ({ verification: "metadata", ...options }),
    limiter,
  );
  const start = (request: Omit<TransferRequest, "verification">): { id: string; done: Promise<TransferJobSnapshot> } => {
    const id = queue.enqueue(request);
    const done = new Promise<TransferJobSnapshot>((resolve) => waiters.set(id, resolve));
    return { id, done };
  };
  return { queue, start, run: (request) => start(request).done };
}

async function waitUntil(check: () => boolean, description: string, timeout = 5000): Promise<void> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Deadline exceeded: ${description}`);
}

test(
  "speed limit charges each remote side of a job",
  async () => {
    const f = await fixture();
    try {
      const size = 200_000;
      await fs.writeFile(`${f.source}/file`, Buffer.alloc(size, 1));
      const cases: { name: string; from: TransferRequest["from"]; to: TransferRequest["to"]; factor: number }[] = [
        { name: "upload", from: { kind: "local" }, to: { kind: "sftp", sessionId: "dest" }, factor: 1 },
        { name: "download", from: { kind: "sftp", sessionId: "source" }, to: { kind: "local" }, factor: 1 },
        {
          name: "server-to-server across sessions",
          from: { kind: "sftp", sessionId: "source" },
          to: { kind: "sftp", sessionId: "dest" },
          factor: 2,
        },
        {
          name: "server-to-server in one session",
          from: { kind: "sftp", sessionId: "source" },
          to: { kind: "sftp", sessionId: "source" },
          factor: 2,
        },
        { name: "local copy", from: { kind: "local" }, to: { kind: "local" }, factor: 0 },
      ];
      for (const entry of cases) {
        const { limiter, charged } = recordingLimiter();
        const h = limitedQueue(f.local, limiter);
        const result = await h.run({
          from: entry.from,
          to: entry.to,
          sourceBase: f.source,
          destDir: f.dest,
          names: ["file"],
        });
        assert.equal(result.state, "completed", `${entry.name}: ${JSON.stringify(result.errors)}`);
        assert.equal(charged(), size * entry.factor, entry.name);
        await fs.rm(`${f.dest}/file`, { force: true });
      }
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 20000 },
);

test(
  "seven channels and two jobs share one limiter",
  async () => {
    const f = await fixture();
    try {
      const size = 64 * 1024;
      const namesA = ["a1", "a2", "a3", "a4"];
      const namesB = ["b1", "b2", "b3", "b4"];
      for (const name of [...namesA, ...namesB]) await fs.writeFile(`${f.source}/${name}`, Buffer.alloc(size, 2));
      const { limiter, charged } = recordingLimiter();
      const h = limitedQueue(f.local, limiter, {}, 7);
      const [a, b] = await Promise.all([
        h.run({
          from: { kind: "local" },
          to: { kind: "sftp", sessionId: "dest" },
          sourceBase: f.source,
          destDir: f.dest,
          names: namesA,
        }),
        h.run({
          from: { kind: "sftp", sessionId: "source" },
          to: { kind: "sftp", sessionId: "dest-two" },
          sourceBase: f.source,
          destDir: f.dest,
          names: namesB,
        }),
      ]);
      assert.equal(a.state, "completed", JSON.stringify(a.errors));
      assert.equal(b.state, "completed", JSON.stringify(b.errors));
      assert.equal(charged(), size * (namesA.length + namesB.length * 2));
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 30000 },
);

test(
  "SHA-256 verification charges network sides only",
  async () => {
    const f = await fixture();
    try {
      const size = 128 * 1024;
      await fs.writeFile(`${f.source}/file`, Buffer.alloc(size, 3));
      const cases: { name: string; from: TransferRequest["from"]; to: TransferRequest["to"]; factor: number }[] = [
        { name: "download", from: { kind: "sftp", sessionId: "source" }, to: { kind: "local" }, factor: 2 },
        { name: "upload", from: { kind: "local" }, to: { kind: "sftp", sessionId: "dest" }, factor: 2 },
        { name: "local copy", from: { kind: "local" }, to: { kind: "local" }, factor: 0 },
      ];
      for (const entry of cases) {
        const { limiter, charged } = recordingLimiter();
        const h = limitedQueue(f.local, limiter, { verification: "sha256" });
        const result = await h.run({
          from: entry.from,
          to: entry.to,
          sourceBase: f.source,
          destDir: f.dest,
          names: ["file"],
        });
        assert.equal(result.state, "completed", `${entry.name}: ${JSON.stringify(result.errors)}`);
        assert.equal(charged(), size * entry.factor, entry.name);
        await fs.rm(`${f.dest}/file`, { force: true });
      }
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 20000 },
);

test("the queue asks for paced copy and verification reads", async () => {
  const f = await fixture();
  try {
    await fs.writeFile(`${f.source}/file`, Buffer.alloc(32 * 1024, 1));
    const paced: boolean[] = [];
    const recording = wrap(f.local, {
      createReadStream: async (p, options) => {
        paced.push(options?.paced === true);
        return f.local.createReadStream(p, options);
      },
    });
    const { limiter } = recordingLimiter();
    const h = limitedQueue(recording, limiter, { verification: "sha256" });
    const result = await h.run({
      from: { kind: "sftp", sessionId: "source" },
      to: { kind: "local" },
      sourceBase: f.source,
      destDir: f.dest,
      names: ["file"],
    });
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.ok(paced.length >= 2, `expected copy plus verification reads, saw ${paced.length}`);
    assert.ok(paced.every(Boolean), "every read the queue starts must be paced");
  } finally {
    await f.cleanup();
  }
});

test(
  "limit waits do not trigger the stall timeout",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/slow`, Buffer.alloc(30_000, 4));
      const limiter = new TransferRateLimiter();
      limiter.setRate(100_000);
      // Pre-charge the bucket so the job's first grant waits about 600 ms,
      // four times the stall timeout. It must still complete.
      await limiter.acquire(60_000, new AbortController().signal);
      const h = limitedQueue(f.local, limiter, { stallTimeoutMs: 150, maxChannelRetries: 0 });
      const result = await h.run({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["slow"],
      });
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.doneBytes, 30_000);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "a destination that never completes still stalls at 0.1 MB/s",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/stuck`, Buffer.alloc(64_000, 9));
      const limiter = new TransferRateLimiter();
      limiter.setRate(100_000);
      const stuck = wrap(f.local, {
        createWriteStream: async () =>
          new Writable({
            write(_chunk, _encoding, callback) {
              void callback; // Deliberately never completes.
            },
          }),
      });
      const h = limitedQueue(stuck, limiter, { stallTimeoutMs: 100, maxChannelRetries: 0 });
      const result = await h.run({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["stuck"],
      });
      assert.equal(result.state, "failed", JSON.stringify(result.errors));
      assert.match(result.errors[0].message, /stalled/);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "lowering or turning off the limit mid-file never fails or restarts it",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/live`, Buffer.alloc(40_000, 5));
      const limiter = new TransferRateLimiter();
      limiter.setRate(50_000);
      const h = limitedQueue(f.local, limiter);
      const started = h.start({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["live"],
      });
      setTimeout(() => limiter.setRate(20_000), 150);
      setTimeout(() => limiter.setRate(null), 450);
      const result = await started.done;
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      assert.equal(result.doneFiles, 1);
      assert.equal(result.items[0]?.doneFiles, 1);
      assert.deepEqual(result.errors, []);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "pausing one job frees the budget for another",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/a-large`, Buffer.alloc(200_000, 6));
      await fs.writeFile(`${f.source}/b-small`, Buffer.alloc(10_000, 7));
      const limiter = new TransferRateLimiter();
      limiter.setRate(50_000);
      const h = limitedQueue(f.local, limiter, {}, 3);
      const first = h.start({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest-a" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["a-large"],
      });
      await waitUntil(() => limiter.pending > 0, "first job waits for budget");
      h.queue.pause(first.id);
      await waitUntil(() => limiter.pending === 0, "paused job releases its waiter");
      const second = await h.run({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest-b" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["b-small"],
      });
      assert.equal(second.state, "completed", JSON.stringify(second.errors));
      h.queue.cancel(first.id);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 15000 },
);

test(
  "reported speeds follow the limit",
  async () => {
    const f = await fixture();
    try {
      await fs.writeFile(`${f.source}/metered`, Buffer.alloc(2 * 1024 * 1024, 8));
      const limiter = new TransferRateLimiter();
      limiter.setRate(1_000_000);
      const h = limitedQueue(f.local, limiter);
      const result = await h.run({
        from: { kind: "local" },
        to: { kind: "sftp", sessionId: "dest" },
        sourceBase: f.source,
        destDir: f.dest,
        names: ["metered"],
      });
      assert.equal(result.state, "completed", JSON.stringify(result.errors));
      const measured = result.speedStats.recentAverageBytesPerSec;
      assert(measured >= 900_000, `measured ${measured} B/s`);
      assert(measured <= 1_100_000, `measured ${measured} B/s`);
    } finally {
      await f.cleanup();
    }
  },
  { timeout: 20000 },
);

test("skipped symlinks are counted separately from skippedFiles on job and item snapshots", async () => {
  const f = await fixture();
  try {
    await fs.mkdir(`${f.source}/mix`, { recursive: true });
    await fs.writeFile(`${f.source}/mix/real.txt`, "hello");
    // Linking a file on Windows needs extra rights; linking a folder does not.
    await fs.symlink(isWindows ? f.root : `${f.source}/mix/real.txt`, `${f.source}/mix/link.txt`, "junction");
    const h = harness(f.local, f.local, "replace");
    const result = await h.run(f.source, f.dest, ["mix"]);
    assert.equal(result.state, "completed", JSON.stringify(result.errors));
    assert.equal(result.totalFiles, 1);
    assert.equal(result.doneFiles, 1);
    assert.equal(result.skippedFiles, 0);
    assert.equal(result.skippedSymlinks, 1);
    assert(result.doneFiles + result.skippedFiles <= result.totalFiles);
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0].totalFiles, 1);
    assert.equal(result.items[0].doneFiles, 1);
    assert.equal(result.items[0].skippedFiles, 0);
    assert.equal(result.items[0].skippedSymlinks, 1);
  } finally {
    await f.cleanup();
  }
});
