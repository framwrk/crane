import {
  CopyRefusedError,
  CopyStoppedError,
  CopyTimeoutError,
  FileCopy,
  type FileCopyHooks,
  type FileCopyOptions,
  type LiveSource,
  isStagingName,
} from "../src/main/services/transfer/file-copy";
import type {
  EndpointStat,
  ReadOptions,
  TransferEndpoint,
  TransferWriteStream,
  WriteOptions,
} from "../src/main/services/transfer/transfer-endpoint";
import { Readable, Writable } from "node:stream";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

const MIB = 1024 * 1024;
const SOURCE = "/source/report.txt";
const FINAL = "/dest/report.txt";
const MTIME = 1_700_000_000_000;

type Step = "stat" | "read" | "write" | "setMeta" | "rename" | "remove" | "copyFile";

interface MemoryFile {
  data: Buffer;
  mtimeMs: number;
  mode: number;
}

/** An in-memory side of a copy that logs each request and can act on it. */
class MemoryEndpoint implements TransferEndpoint {
  supportsRanges = false;
  supportsMultiplexing = false;
  copyFile?: TransferEndpoint["copyFile"];
  files = new Map<string, MemoryFile>();
  writeStarts: number[] = [];
  /** Accept writes but never finish them. */
  stallWrites = false;
  /** Runs before each request; a throw fails it. */
  before: (step: Step, path: string) => void | Promise<void> = () => {};
  /** Runs after each chunk is stored. */
  onChunk: (path: string) => void = () => {};
  /** Changes what a read returns, without changing the file. */
  onRead: (path: string, data: Buffer) => Buffer = (_path, data) => data;

  constructor(private log: string[] = []) {}

  private async step(step: Step, path: string): Promise<void> {
    if (step !== "stat") this.log.push(step);
    await this.before(step, path);
  }

  async statOrNull(path: string): Promise<EndpointStat | null> {
    await this.step("stat", path);
    const file = this.files.get(path);
    if (!file) return null;
    return { size: file.data.length, mtimeMs: file.mtimeMs, mode: file.mode, isDir: false, isSymlink: false };
  }

  async listEntries(): Promise<{ name: string; stat: EndpointStat }[]> {
    return [];
  }

  async mkdirp(): Promise<void> {
    // Folders are implied by paths.
  }

  async createReadStream(path: string, options: ReadOptions = {}): Promise<Readable> {
    await this.step("read", path);
    const file = this.files.get(path);
    if (!file) throw new Error(`Missing file: ${path}`);
    const data = this.onRead(path, file.data).subarray(options.start ?? 0, (options.end ?? file.data.length) + 1);
    const chunks: Buffer[] = [];
    for (let at = 0; at < data.length; at += MIB) chunks.push(data.subarray(at, at + MIB));
    return Readable.from(chunks);
  }

  async createWriteStream(path: string, mode = 0o600, options: WriteOptions = {}): Promise<TransferWriteStream> {
    await this.step("write", path);
    const start = options.start ?? 0;
    this.writeStarts.push(start);
    const file = start > 0 ? this.files.get(path)! : { data: Buffer.alloc(0), mtimeMs: 0, mode };
    this.files.set(path, file);
    let position = start;
    const stream = new Writable({
      highWaterMark: 1,
      write: (chunk: Buffer, _encoding, callback) => {
        if (this.stallWrites) return;
        const grown = Buffer.alloc(Math.max(file.data.length, position + chunk.length));
        file.data.copy(grown);
        chunk.copy(grown, position);
        file.data = grown;
        position += chunk.length;
        this.onChunk(path);
        callback();
      },
    });
    return Object.assign(stream, { confirmedBytes: () => position });
  }

  async setMeta(path: string, meta: { mtimeMs: number; mode?: number }): Promise<void> {
    await this.step("setMeta", path);
    const file = this.files.get(path)!;
    file.mtimeMs = meta.mtimeMs;
    if (meta.mode !== undefined) file.mode = meta.mode;
  }

  async renameReplacing(from: string, to: string): Promise<void> {
    await this.step("rename", from);
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }

  async removeFile(path: string): Promise<void> {
    await this.step("remove", path);
    this.files.delete(path);
  }

  dispose(): void {
    // Nothing to release.
  }
}

interface Setup {
  copy: FileCopy;
  from: MemoryEndpoint;
  to: MemoryEndpoint;
  /** Hook calls and destination requests, in order. */
  log: string[];
  stop: AbortController;
  /** Bytes reported as copied minus bytes given back. */
  progress(): number;
  returned: string[];
}

function setup(data: Buffer, options: Partial<FileCopyOptions> = {}, hooks: FileCopyHooks = {}): Setup {
  const log: string[] = [];
  const returned: string[] = [];
  let progress = 0;
  const from = new MemoryEndpoint();
  const to = new MemoryEndpoint(log);
  from.files.set(SOURCE, { data, mtimeMs: MTIME, mode: 0o100640 });
  const copy = new FileCopy({
    label: "report.txt",
    from: { endpoint: from, ref: { kind: "local" } },
    to: { endpoint: to, ref: { kind: "sftp", sessionId: "s1" } },
    source: { kind: "fixed", path: SOURCE, size: data.length, mtimeMs: MTIME, mode: 0o100640 },
    finalPath: FINAL,
    timeoutMs: () => 5_000,
    ...options,
    hooks: {
      beforeStaging: () => void log.push("record staging"),
      beforeCommit: () => void log.push("record commit"),
      committed: () => void log.push("committed"),
      copied: (bytes) => {
        progress += bytes;
      },
      returned: (bytes, reason) => {
        progress -= bytes;
        returned.push(reason);
      },
      ...hooks,
    },
  });
  return { copy, from, to, log, stop: new AbortController(), progress: () => progress, returned };
}

function patterned(size: number): Buffer {
  const data = Buffer.alloc(size);
  for (let at = 0; at < size; at += 4096) data.writeUInt32LE(at, at);
  return data;
}

describe("staging and journal order", () => {
  test("ownership is recorded before the staging file exists, and the commit intent before the rename", async () => {
    let existedWhenRecorded: boolean | null = null;
    const { copy, to, log, stop, progress } = setup(
      Buffer.from("content"),
      {},
      {
        beforeStaging: (stagingPath) => {
          existedWhenRecorded = to.files.has(stagingPath);
          log.push("record staging");
        },
      },
    );

    expect(copy.stagingRecorded).toBe(false);
    expect(await copy.run(stop.signal)).toEqual({ status: "copied", content: null });

    expect(existedWhenRecorded).toBe(false);
    expect(log).toEqual(["record staging", "write", "setMeta", "record commit", "rename", "committed"]);
    expect(copy.stagingRecorded).toBe(true);
    expect([...to.files.keys()]).toEqual([FINAL]);
    expect(to.files.get(FINAL)).toEqual({ data: Buffer.from("content"), mtimeMs: MTIME, mode: 0o100640 });
    expect(progress()).toBe("content".length);
  });

  test("the staging file is a Crane staging name beside the final file", () => {
    const { copy } = setup(Buffer.from("content"));
    const slash = copy.stagingPath.lastIndexOf("/");
    expect(copy.stagingPath.slice(0, slash)).toBe("/dest");
    expect(isStagingName(copy.stagingPath.slice(slash + 1))).toBe(true);
    expect(isStagingName("report.crane-part")).toBe(false);
  });

  test("a failed ownership record creates no staging file", async () => {
    const { copy, to, log, stop } = setup(
      Buffer.from("content"),
      {},
      {
        beforeStaging: () => {
          throw new Error("disk full");
        },
      },
    );

    expect(await copy.run(stop.signal)).toMatchObject({
      status: "failed",
      error: { message: "disk full" },
      commitIssued: false,
    });
    expect(log).toEqual([]);
    expect(to.files.size).toBe(0);
    expect(copy.stagingRecorded).toBe(false);
  });

  test("a failed commit record never renames", async () => {
    const { copy, to, log, stop } = setup(
      Buffer.from("content"),
      {},
      {
        beforeCommit: () => {
          throw new Error("disk full");
        },
      },
    );

    expect(await copy.run(stop.signal)).toMatchObject({ status: "failed", commitIssued: false });
    expect(log).not.toContain("rename");
    expect(to.files.has(FINAL)).toBe(false);
  });

  test("a fast copy that falls back to a stream records ownership once", async () => {
    const log: string[] = [];
    const volume = new MemoryEndpoint(log);
    // Another volume on this Mac, which cannot clone from the source's volume.
    volume.copyFile = async () => {
      log.push("copyFile");
      return false;
    };
    const { copy, stop } = setup(
      Buffer.from("content"),
      { to: { endpoint: volume, ref: { kind: "local" } } },
      { beforeStaging: () => void log.push("record staging") },
    );

    expect((await copy.run(stop.signal)).status).toBe("copied");
    expect(log).toEqual(["record staging", "copyFile", "write", "setMeta", "rename"]);
  });

  test("a refused check stops the copy and is never retried", async () => {
    class Changed extends CopyRefusedError {}
    let asked = 0;
    const { copy, log, stop } = setup(
      Buffer.from("content"),
      { maxRetries: () => 5 },
      {
        check: async (phase) => {
          if (phase === "commit") throw new Changed("connection closed while the file changed");
          return null;
        },
        interrupted: () => {
          asked++;
          return "resume";
        },
      },
    );

    expect(await copy.run(stop.signal)).toMatchObject({ status: "failed", commitIssued: false });
    expect(asked).toBe(0);
    expect(log).not.toContain("record commit");
  });
});

describe("stopping", () => {
  const stages: { name: string; side: "from" | "to"; step: Step; recorded: boolean }[] = [
    { name: "while the source is checked", side: "from", step: "stat", recorded: false },
    { name: "while the source opens", side: "from", step: "read", recorded: false },
    { name: "while the staging file opens", side: "to", step: "write", recorded: true },
    { name: "while metadata is written", side: "to", step: "setMeta", recorded: true },
  ];

  for (const { name, side, step, recorded } of stages) {
    test(`a stop ${name} commits nothing and can be resumed`, async () => {
      const { copy, from, to, log, stop, progress } = setup(Buffer.from("content"));
      const endpoint = side === "from" ? from : to;
      endpoint.before = (current) => {
        if (current === step) stop.abort(new Error("Transfer interrupted"));
      };

      expect(await copy.run(stop.signal)).toEqual({ status: "resume" });
      expect(copy.stagingRecorded).toBe(recorded);
      expect(log.includes("record staging")).toBe(recorded);
      expect(log).not.toContain("record commit");
      expect(to.files.has(FINAL)).toBe(false);
      expect(progress()).toBe(0);

      endpoint.before = () => {};
      expect((await copy.run(new AbortController().signal)).status).toBe("copied");
      expect(log.filter((entry) => entry === "record staging")).toHaveLength(1);
      expect(progress()).toBe("content".length);
    });
  }

  test("a stop during verification commits nothing", async () => {
    const { copy, to, log, stop } = setup(
      Buffer.from("content"),
      { verify: true },
      {
        verifying: (checkedBytes) => {
          if (checkedBytes > 0) stop.abort(new Error("Transfer interrupted"));
        },
      },
    );

    expect(await copy.run(stop.signal)).toEqual({ status: "resume" });
    expect(log).not.toContain("rename");
    expect(to.files.has(FINAL)).toBe(false);
  });

  test("a caller that gives up gets a failure and its progress back", async () => {
    const { copy, to, stop, progress } = setup(Buffer.from("content"), {}, { interrupted: () => "stop" });
    to.before = (step) => {
      if (step === "setMeta") stop.abort(new Error("Transfer interrupted"));
    };

    expect((await copy.run(stop.signal)).status).toBe("failed");
    expect(progress()).toBe(0);
    await copy.removeStaging();
    expect(to.files.size).toBe(0);
  });

  test("a stop after the rename was sent still counts the file as copied", async () => {
    const { copy, to, log, stop } = setup(Buffer.from("content"));
    to.before = (step) => {
      if (step === "rename") stop.abort(new Error("Transfer interrupted"));
    };

    expect((await copy.run(stop.signal)).status).toBe("copied");
    expect(log.at(-1)).toBe("committed");
  });
});

describe("stall, retry and resume", () => {
  test("a copy without progress fails as stalled and is not retried", async () => {
    const { copy, to, stop, progress } = setup(Buffer.from("content"), { timeoutMs: () => 30, maxRetries: () => 5 });
    to.stallWrites = true;

    const outcome = await copy.run(stop.signal);
    expect(outcome).toMatchObject({
      status: "failed",
      error: { message: "Transfer stalled: no progress for 1s" },
      commitIssued: false,
    });
    expect(progress()).toBe(0);
    expect(to.files.has(FINAL)).toBe(false);
  });

  test("a dead channel is retried up to the limit", async () => {
    const { copy, to, stop } = setup(Buffer.from("content"), { maxRetries: () => 1 });
    to.before = (step) => {
      if (step === "write") throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    };

    expect(await copy.run(stop.signal)).toEqual({ status: "resume" });
    expect(await copy.run(stop.signal)).toMatchObject({ status: "failed", error: { message: "read ECONNRESET" } });
  });

  test("an ordinary error is not retried", async () => {
    const { copy, to, stop } = setup(Buffer.from("content"), { maxRetries: () => 5 });
    to.before = (step) => {
      if (step === "write") throw new Error("Permission denied");
    };

    expect(await copy.run(stop.signal)).toMatchObject({ status: "failed", error: { message: "Permission denied" } });
  });

  /** A 16 MiB copy interrupted once 4 MiB reached the destination. */
  async function interrupted(): Promise<Setup & { data: Buffer }> {
    const data = patterned(16 * MIB);
    const started = setup(data);
    started.from.supportsRanges = true;
    started.to.supportsRanges = true;
    started.to.onChunk = (path) => {
      if (started.to.files.get(path)!.data.length >= 4 * MIB) started.stop.abort(new Error("Transfer interrupted"));
    };
    expect(await started.copy.run(started.stop.signal)).toEqual({ status: "resume" });
    started.to.onChunk = () => {};
    return { ...started, data };
  }

  test("a large file continues from the bytes the destination confirmed", async () => {
    const { copy, to, log, data, progress } = await interrupted();
    const { checkpoint } = copy;
    expect(checkpoint).toBeGreaterThanOrEqual(4 * MIB);
    expect(checkpoint).toBeLessThan(data.length);
    expect(progress()).toBe(checkpoint);

    expect((await copy.run(new AbortController().signal)).status).toBe("copied");
    expect(to.writeStarts).toEqual([0, checkpoint]);
    expect(log.filter((entry) => entry === "record staging")).toHaveLength(1);
    expect(to.files.get(FINAL)!.data.equals(data)).toBe(true);
    expect(progress()).toBe(data.length);
  });

  test("a large file restarts when its staging file is gone", async () => {
    const { copy, to, data, progress, returned } = await interrupted();
    to.files.delete(copy.stagingPath);

    expect((await copy.run(new AbortController().signal)).status).toBe("copied");
    expect(returned.at(-1)).toBe("stagingLost");
    expect(to.writeStarts).toEqual([0, 0]);
    expect(to.files.get(FINAL)!.data.equals(data)).toBe(true);
    expect(progress()).toBe(data.length);
  });

  test("discard gives the checkpoint back", async () => {
    const { copy, progress } = await interrupted();
    copy.discard();
    expect(copy.checkpoint).toBe(0);
    expect(progress()).toBe(0);
  });

  test("a large file uses the free range slots", async () => {
    const data = patterned(16 * MIB);
    const { copy, from, to, log, stop, progress } = setup(data, { rangeSlots: () => 4 });
    from.supportsRanges = true;
    to.supportsRanges = true;
    to.supportsMultiplexing = true;

    expect((await copy.run(stop.signal)).status).toBe("copied");
    expect([...to.writeStarts].sort((a, b) => a - b)).toEqual([0, 4 * MIB, 8 * MIB, 12 * MIB]);
    expect(log.slice(0, 2)).toEqual(["record staging", "write"]);
    expect(to.files.get(FINAL)!.data.equals(data)).toBe(true);
    expect(progress()).toBe(data.length);
  });
});

describe("before and during the commit", () => {
  test("a source that changed is not committed", async () => {
    const { copy, from, to, stop } = setup(Buffer.from("content"));
    to.before = (step) => {
      if (step === "write") from.files.get(SOURCE)!.mtimeMs = MTIME + 1_000;
    };

    expect(await copy.run(stop.signal)).toMatchObject({
      status: "failed",
      error: { message: "Source changed during transfer: report.txt. Retry to copy the new version." },
    });
    expect(to.files.has(FINAL)).toBe(false);
  });

  test("the commit record carries the verified checksum", async () => {
    const digests: (string | null)[] = [];
    const { copy, stop } = setup(
      Buffer.from("content"),
      { verify: true },
      { beforeCommit: (expectedDigest) => void digests.push(expectedDigest) },
    );

    expect((await copy.run(stop.signal)).status).toBe("copied");
    expect(digests).toEqual([createHash("sha256").update("content").digest("hex")]);
  });

  test("a checksum mismatch keeps the old file and is not retried", async () => {
    const { copy, to, log, stop, progress } = setup(
      Buffer.from("content"),
      { verify: true, maxRetries: () => 5 },
      { interrupted: () => "resume" },
    );
    const old = { data: Buffer.from("old"), mtimeMs: 1, mode: 0o100644 };
    to.files.set(FINAL, old);
    to.onRead = () => Buffer.from("c0ntent");

    expect(await copy.run(stop.signal)).toMatchObject({
      status: "failed",
      error: { message: "SHA-256 mismatch: report.txt. Retry to copy fresh content." },
      commitIssued: false,
    });
    expect(log).not.toContain("record commit");
    expect(to.files.get(FINAL)).toBe(old);
    expect(progress()).toBe(0);
  });

  test("a failed rename reports an unknown result and is never retried", async () => {
    const { copy, to, log, stop, progress } = setup(
      Buffer.from("content"),
      { maxRetries: () => 5 },
      { interrupted: () => "resume" },
    );
    to.before = (step) => {
      if (step === "rename") throw Object.assign(new Error("connection lost"), { code: "ECONNRESET" });
    };

    expect(await copy.run(stop.signal)).toMatchObject({
      status: "failed",
      error: { message: "connection lost" },
      commitIssued: true,
    });
    expect(log).toEqual(["record staging", "write", "setMeta", "record commit", "rename"]);
    // Its owner decides when to remove the staging file.
    expect(to.files.has(copy.stagingPath)).toBe(true);
    expect(progress()).toBe(0);
  });
});

describe("live source", () => {
  function live(size: () => Promise<number>): { source: LiveSource } {
    return { source: { kind: "live", path: SOURCE, mode: 0o100600, size } };
  }

  test("copies what was read, stamps it now, and reports its checksum", async () => {
    const started = Date.now();
    const { copy, from, to, stop } = setup(
      Buffer.from("before"),
      live(async () => {
        // Saved again after the size was read: not an error for a live source.
        from.files.get(SOURCE)!.data = Buffer.from("saved again");
        return "before".length;
      }),
    );

    expect(await copy.run(stop.signal)).toEqual({
      status: "copied",
      content: { size: "saved again".length, hash: createHash("sha256").update("saved again").digest("hex") },
    });
    const final = to.files.get(FINAL)!;
    expect(final.data.toString()).toBe("saved again");
    expect(final.mode).toBe(0o100600);
    expect(final.mtimeMs).toBeGreaterThanOrEqual(started);
  });

  test("waits for the commit record and does not rename after a stop during it", async () => {
    const { copy, to, log, stop } = setup(
      Buffer.from("content"),
      live(async () => 7),
      {
        beforeCommit: async () => {
          await Promise.resolve();
          stop.abort();
        },
      },
    );

    const outcome = await copy.run(stop.signal);
    expect(outcome.status === "failed" && outcome.error).toBeInstanceOf(CopyStoppedError);
    expect(outcome).toMatchObject({ commitIssued: false });
    expect(log).not.toContain("rename");
    expect(to.files.size).toBe(0);
  });

  test("a stop that races the rename reports an unknown result", async () => {
    const { copy, to, stop } = setup(
      Buffer.from("content"),
      live(async () => 7),
    );
    to.before = (step) => {
      if (step === "rename") stop.abort();
    };

    const outcome = await copy.run(stop.signal);
    expect(outcome.status === "failed" && outcome.error).toBeInstanceOf(CopyStoppedError);
    expect(outcome).toMatchObject({ commitIssued: true });
  });

  test("the time limit covers the whole copy and removes the staging file", async () => {
    const { copy, to, log, stop } = setup(Buffer.from("content"), { ...live(async () => 7), timeoutMs: () => 30 });
    to.stallWrites = true;

    const outcome = await copy.run(stop.signal);
    expect(outcome.status === "failed" && outcome.error).toBeInstanceOf(CopyTimeoutError);
    expect(log.at(-1)).toBe("remove");
    expect(to.files.size).toBe(0);
  });
});
