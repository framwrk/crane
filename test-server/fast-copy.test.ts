import { type CopyFileOptions, type TransferEndpoint, makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { type QueueJournal, TransferQueue } from "../src/main/services/transfer/transfer-queue";
import type { TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs, constants as fsConstants } from "node:fs";
import type { AddressInfo } from "node:net";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { S3Endpoint } from "../src/main/services/s3/s3-endpoint";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { Server as SshServer } from "ssh2";
import { WebDavEndpoint } from "../src/main/services/webdav/webdav-endpoint";
import { copyObject } from "../src/main/services/s3/s3-ops";
import { generateKeyPairSync } from "node:crypto";
import { isWindows } from "../src/shared/platform/platform.utils";
import { join } from "node:path";
import { locationFor } from "../src/main/services/s3/s3-path";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

const localSessions = {
  status: () => "connected",
  transferConcurrency: () => 2,
} as unknown as SessionManager;

async function withTempDirs(fn: (dirs: { root: string; src: string; dest: string }) => Promise<void>): Promise<void> {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-fast-copy-")));
  const src = join(root, "src");
  const dest = join(root, "dest");
  await fs.mkdir(src);
  await fs.mkdir(dest);
  try {
    await fn({ root, src, dest });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

/** Whether the temporary folder's disk can clone files. APFS can, and so can Btrfs, but not ext4. */
const canClone = await (async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "crane-fast-copy-"));
  try {
    await fs.writeFile(join(dir, "a"), "a");
    await fs.copyFile(join(dir, "a"), join(dir, "b"), fsConstants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})();
// Only Linux skips: elsewhere a disk that stops cloning should fail these tests.
const skipClone = !canClone && process.platform === "linux";

function runQueue(
  endpointFactory: (sessions: SessionManager, ref: TransferRequest["from"]) => TransferEndpoint,
  request: Omit<TransferRequest, "verification">,
  options: {
    sessions?: SessionManager;
    concurrency?: number;
    verification?: "metadata" | "sha256";
    journal?: QueueJournal | null;
    journalEndpoints?: { from: { kind: "local" }; to: { kind: "local" } };
  } = {},
): Promise<TransferJobSnapshot> {
  return new Promise((resolve) => {
    const queue = new TransferQueue(
      options.sessions ?? localSessions,
      {
        onUpdate: () => {},
        onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
        record: resolve,
      },
      options.concurrency ?? 2,
      endpointFactory,
      () => ({ verification: options.verification ?? "metadata" }),
      undefined,
      options.journal ?? null,
    );
    queue.enqueue(request, options.journalEndpoints ? { journal: options.journalEndpoints } : undefined);
  });
}

describe("Local APFS CoW copyFile", () => {
  test.skipIf(skipClone)("local-to-local copy uses copyFile without streaming and preserves content and metadata", async () => {
    await withTempDirs(async ({ src, dest }) => {
      const payload = Buffer.alloc(128 * 1024, 42);
      const srcFile = join(src, "sample.bin");
      await fs.writeFile(srcFile, payload);
      await fs.chmod(srcFile, 0o640);
      const fixedMtime = new Date(1_700_000_000_000);
      await fs.utimes(srcFile, fixedMtime, fixedMtime);

      const endpoint = makeEndpoint(localSessions, { kind: "local" });
      let readCalls = 0;
      let writeCalls = 0;
      let copyCalls = 0;
      const origRead = endpoint.createReadStream.bind(endpoint);
      const origWrite = endpoint.createWriteStream.bind(endpoint);
      const origCopy = endpoint.copyFile!.bind(endpoint);
      endpoint.createReadStream = async (...args) => {
        readCalls++;
        return origRead(...args);
      };
      endpoint.createWriteStream = async (...args) => {
        writeCalls++;
        return origWrite(...args);
      };
      endpoint.copyFile = async (...args) => {
        copyCalls++;
        return origCopy(...args);
      };

      const result = await runQueue(() => endpoint, {
        from: { kind: "local" },
        to: { kind: "local" },
        sourceBase: src,
        destDir: dest,
        names: ["sample.bin"],
      });

      expect(result.state).toBe("completed");
      expect(result.doneFiles).toBe(1);
      expect(result.doneBytes).toBe(payload.length);
      expect(copyCalls).toBe(1);
      expect(readCalls).toBe(0);
      expect(writeCalls).toBe(0);

      const destFile = join(dest, "sample.bin");
      expect(await fs.readFile(destFile)).toEqual(payload);
      const st = await fs.stat(destFile);
      expect(st.mode & 0o777).toBe(isWindows ? 0o666 : 0o640);
      expect(Math.floor(st.mtimeMs / 1000)).toBe(Math.floor(fixedMtime.getTime() / 1000));
      expect(await fs.readdir(dest)).toEqual(["sample.bin"]);
    });
  });

  test.skipIf(isWindows || skipClone)("restricts staged file permissions to requested mode", async () => {
    await withTempDirs(async ({ src, dest }) => {
      const srcFile = join(src, "open.txt");
      const partFile = join(dest, ".crane-stage.crane-part");
      await fs.writeFile(srcFile, "secret");
      await fs.chmod(srcFile, 0o644);

      const endpoint = makeEndpoint(localSessions, { kind: "local" });
      const copied = await endpoint.copyFile!(srcFile, partFile, { mode: 0o600 });
      expect(copied).toBe(true);
      const st = await fs.stat(partFile);
      expect(st.mode & 0o777).toBe(0o600);
    });
  });

  for (const code of ["EXDEV", "ENOTSUP"] as const) {
    test(`falls back seamlessly to streaming when copyFile returns ${code}`, async () => {
      await withTempDirs(async ({ src, dest }) => {
        const payload = Buffer.from("cross-volume-fallback-payload");
        await fs.writeFile(join(src, "file.txt"), payload);

        const copySpy = spyOn(fs, "copyFile").mockRejectedValueOnce(Object.assign(new Error(`Simulated ${code}`), { code }));
        try {
          const endpoint = makeEndpoint(localSessions, { kind: "local" });
          let readCalls = 0;
          let writeCalls = 0;
          const origRead = endpoint.createReadStream.bind(endpoint);
          const origWrite = endpoint.createWriteStream.bind(endpoint);
          endpoint.createReadStream = async (...args) => {
            readCalls++;
            return origRead(...args);
          };
          endpoint.createWriteStream = async (...args) => {
            writeCalls++;
            return origWrite(...args);
          };

          const result = await runQueue(() => endpoint, {
            from: { kind: "local" },
            to: { kind: "local" },
            sourceBase: src,
            destDir: dest,
            names: ["file.txt"],
          });

          expect(result.state).toBe("completed");
          expect(result.doneBytes).toBe(payload.length);
          expect(readCalls).toBe(1);
          expect(writeCalls).toBe(1);
          expect(await fs.readFile(join(dest, "file.txt"))).toEqual(payload);
          expect(await fs.readdir(dest)).toEqual(["file.txt"]);
        } finally {
          copySpy.mockRestore();
        }
      });
    });
  }

  test("records journal staging before copyFile, commitIntent before rename, and completed after", async () => {
    await withTempDirs(async ({ src, dest }) => {
      await fs.writeFile(join(src, "doc.txt"), "journaled");
      const events: string[] = [];
      const journal: QueueJournal = {
        createJob: () => "job-1",
        recordManifest: () => {},
        updateFiles: (_id, updates) => {
          for (const entry of updates) {
            if (entry.update.state) events.push(`journal:${entry.update.state}`);
          }
        },
        setJobState: () => {},
        clearStaging: () => {},
        beginRecovery: () => {
          throw new Error("unused");
        },
        ownsStaging: () => false,
        discard: () => ({ removed: true }),
      };

      const endpoint = makeEndpoint(localSessions, { kind: "local" });
      const origCopy = endpoint.copyFile!.bind(endpoint);
      const origRename = endpoint.renameReplacing.bind(endpoint);
      endpoint.copyFile = async (sourcePath, destPartPath, options) => {
        events.push("op:copyFile");
        return origCopy(sourcePath, destPartPath, options);
      };
      endpoint.renameReplacing = async (from, to, options) => {
        events.push("op:rename");
        return origRename(from, to, options);
      };

      const result = await runQueue(
        () => endpoint,
        {
          from: { kind: "local" },
          to: { kind: "local" },
          sourceBase: src,
          destDir: dest,
          names: ["doc.txt"],
        },
        { journal, journalEndpoints: { from: { kind: "local" }, to: { kind: "local" } } },
      );

      expect(result.state).toBe("completed");
      expect(events).toEqual(["journal:copying", "op:copyFile", "journal:commitIntent", "op:rename", "journal:completed"]);
    });
  });

  test.skipIf(skipClone)("SHA-256 verification checks cloned staging file and rejects corruption before replace", async () => {
    await withTempDirs(async ({ src, dest }) => {
      await fs.writeFile(join(src, "verified.bin"), Buffer.from("good-content"));
      await fs.writeFile(join(dest, "verified.bin"), Buffer.from("existing-dest"));

      const endpoint = makeEndpoint(localSessions, { kind: "local" });
      let observedMode: number | undefined;
      const origCopy = endpoint.copyFile!.bind(endpoint);
      endpoint.copyFile = async (sourcePath, destPartPath, options) => {
        observedMode = options?.mode;
        const ok = await origCopy(sourcePath, destPartPath, options);
        // Corrupt the staged file to verify SHA-256 catches it before commit.
        await fs.writeFile(destPartPath, Buffer.from("bad!-content"));
        return ok;
      };

      const result = await runQueue(
        () => endpoint,
        {
          from: { kind: "local" },
          to: { kind: "local" },
          sourceBase: src,
          destDir: dest,
          names: ["verified.bin"],
        },
        { verification: "sha256" },
      );

      expect(observedMode).toBe(0o600);
      expect(result.state).toBe("failed");
      expect(result.errors[0]?.message).toMatch(/SHA-256 mismatch/);
      expect((await fs.readFile(join(dest, "verified.bin"))).toString()).toBe("existing-dest");
      expect(await fs.readdir(dest)).toEqual(["verified.bin"]);
    });
  });

  test("cancel during copyFile cleans staging and preserves existing destination", async () => {
    await withTempDirs(async ({ src, dest }) => {
      await fs.writeFile(join(src, "cancel.bin"), Buffer.from("new-content"));
      await fs.writeFile(join(dest, "cancel.bin"), Buffer.from("original-dest"));

      const endpoint = makeEndpoint(localSessions, { kind: "local" });
      let startedCopy!: () => void;
      const copyStarted = new Promise<void>((resolve) => (startedCopy = resolve));
      endpoint.copyFile = async (_src, destPartPath, options) => {
        await fs.writeFile(destPartPath, Buffer.from("partial"));
        startedCopy();
        await new Promise<void>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return true;
      };

      let done!: (snapshot: TransferJobSnapshot) => void;
      const finished = new Promise<TransferJobSnapshot>((resolve) => (done = resolve));
      const queue = new TransferQueue(
        localSessions,
        {
          onUpdate: () => {},
          onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
          record: done,
        },
        1,
        () => endpoint,
      );
      const id = queue.enqueue({
        from: { kind: "local" },
        to: { kind: "local" },
        sourceBase: src,
        destDir: dest,
        names: ["cancel.bin"],
      });

      await copyStarted;
      queue.cancel(id);
      const result = await finished;

      expect(result.state).toBe("canceled");
      expect((await fs.readFile(join(dest, "cancel.bin"))).toString()).toBe("original-dest");
      expect(await fs.readdir(dest)).toEqual(["cancel.bin"]);
    });
  });
});

describe("SFTP copy-data fast copy", () => {
  interface MockSftpState {
    files: Map<string, { data: Buffer; mode: number; mtime: number }>;
    copyDataCalls: number;
    readCalls: number;
    writeCalls: number;
    fsetstatCalls: number;
    unlinked: string[];
    acquires: number;
    releases: boolean[];
  }

  function createMockSftpSession(options: {
    supportCopyData: boolean;
    unsupportedMode?: "extension" | "code8";
    concurrency?: number;
  }): { sessions: SessionManager; state: MockSftpState } {
    const state: MockSftpState = {
      files: new Map(),
      copyDataCalls: 0,
      readCalls: 0,
      writeCalls: 0,
      fsetstatCalls: 0,
      unlinked: [],
      acquires: 0,
      releases: [],
    };
    let nextHandle = 1;
    const handles = new Map<string, { path: string; flags: string }>();

    const sftp: Record<string, unknown> = {
      ...(options.unsupportedMode === "extension" ? { _extensions: {} } : { _extensions: { "copy-data": "1" } }),
      lstat(p: string, cb: (err: unknown, stats?: unknown) => void) {
        if (p === "/src" || p === "/dest") {
          cb(null, { size: 0, mtime: 1_700_000_000, mode: 0o040755 });
          return;
        }
        const entry = state.files.get(p);
        if (!entry) {
          cb(Object.assign(new Error("ENOENT"), { code: 2 }));
          return;
        }
        cb(null, { size: entry.data.length, mtime: entry.mtime, mode: 0o100000 | entry.mode });
      },
      readdir(dir: string, cb: (err: unknown, list?: unknown[]) => void) {
        const prefix = `${dir}/`;
        const list = [...state.files.entries()]
          .filter(([p]) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
          .map(([p, entry]) => ({
            filename: p.slice(prefix.length),
            attrs: { size: entry.data.length, mtime: entry.mtime, mode: 0o100000 | entry.mode },
          }));
        cb(null, list);
      },
      mkdir(_p: string, cb: (err?: unknown) => void) {
        cb();
      },
      open(p: string, flags: string, mode: number, cb: (err: unknown, handle?: Buffer) => void) {
        if (flags === "r" && !state.files.has(p)) {
          cb(Object.assign(new Error("ENOENT"), { code: 2 }));
          return;
        }
        if (flags === "w") {
          state.files.set(p, { data: Buffer.alloc(0), mode: mode & 0o7777, mtime: 1_700_000_000 });
        }
        const id = Buffer.from(`h${nextHandle++}`);
        handles.set(id.toString(), { path: p, flags });
        cb(null, id);
      },
      read(
        handle: Buffer,
        buf: Buffer,
        offset: number,
        length: number,
        position: number,
        cb: (err: unknown, bytesRead?: number, data?: Buffer) => void,
      ) {
        state.readCalls++;
        const info = handles.get(handle.toString());
        const file = info ? state.files.get(info.path) : undefined;
        if (!file) return cb(new Error("bad handle"));
        const bytesRead = Math.max(0, Math.min(length, file.data.length - position));
        if (bytesRead > 0) file.data.copy(buf, offset, position, position + bytesRead);
        cb(null, bytesRead, buf.subarray(offset, offset + bytesRead));
      },
      write(handle: Buffer, buf: Buffer, offset: number, length: number, position: number, cb: (err?: unknown) => void) {
        state.writeCalls++;
        const info = handles.get(handle.toString());
        const file = info ? state.files.get(info.path) : undefined;
        if (!file) return cb(new Error("bad handle"));
        const chunk = buf.subarray(offset, offset + length);
        const end = position + length;
        if (end > file.data.length) {
          const grown = Buffer.alloc(end);
          file.data.copy(grown);
          file.data = grown;
        }
        chunk.copy(file.data, position);
        cb();
      },
      ext_copy_data(
        srcHandle: Buffer,
        srcOffset: number,
        len: number,
        dstHandle: Buffer,
        dstOffset: number,
        cb: (err?: unknown) => void,
      ) {
        state.copyDataCalls++;
        if (!options.supportCopyData) {
          cb(Object.assign(new Error("Operation unsupported"), { code: 8 }));
          return;
        }
        const srcInfo = handles.get(srcHandle.toString());
        const dstInfo = handles.get(dstHandle.toString());
        const srcFile = srcInfo ? state.files.get(srcInfo.path) : undefined;
        const dstFile = dstInfo ? state.files.get(dstInfo.path) : undefined;
        if (!srcFile || !dstFile) return cb(new Error("bad handle"));
        const slice = len === 0 ? srcFile.data.subarray(srcOffset) : srcFile.data.subarray(srcOffset, srcOffset + len);
        const out = Buffer.alloc(dstOffset + slice.length);
        slice.copy(out, dstOffset);
        dstFile.data = out;
        cb();
      },
      fsetstat(handle: Buffer, attrs: { mode?: number; mtime?: number }, cb: (err?: unknown) => void) {
        state.fsetstatCalls++;
        const info = handles.get(handle.toString());
        const file = info ? state.files.get(info.path) : undefined;
        if (file) {
          if (attrs.mode !== undefined) file.mode = attrs.mode;
          if (attrs.mtime !== undefined) file.mtime = attrs.mtime;
        }
        cb();
      },
      close(handle: Buffer, cb: (err?: unknown) => void) {
        handles.delete(handle.toString());
        cb();
      },
      ext_openssh_rename(from: string, to: string, cb: (err?: unknown) => void) {
        const entry = state.files.get(from);
        if (!entry) return cb(Object.assign(new Error("ENOENT"), { code: 2 }));
        state.files.delete(from);
        state.files.set(to, entry);
        cb();
      },
      unlink(p: string, cb: (err?: unknown) => void) {
        state.unlinked.push(p);
        state.files.delete(p);
        cb();
      },
    };

    const sessions = {
      status: () => "connected",
      protocol: () => "sftp",
      transferConcurrency: () => options.concurrency ?? 1,
      acquireTransferChannel: async () => {
        state.acquires++;
        return {
          sftp,
          release: (broken = false) => {
            state.releases.push(broken);
          },
        };
      },
    } as unknown as SessionManager;

    return { sessions, state };
  }

  test("uses ext_copy_data on same-session copy at concurrency=1 without streaming", async () => {
    const { sessions, state } = createMockSftpSession({ supportCopyData: true, concurrency: 1 });
    state.files.set("/src/a.bin", { data: Buffer.from("alpha-payload"), mode: 0o640, mtime: 1_700_000_123 });
    state.files.set("/src/b.bin", { data: Buffer.from("beta-payload"), mode: 0o600, mtime: 1_700_000_456 });

    const result = await runQueue(
      makeEndpoint,
      {
        from: { kind: "sftp", sessionId: "s1" },
        to: { kind: "sftp", sessionId: "s1" },
        sourceBase: "/src",
        destDir: "/dest",
        names: ["a.bin", "b.bin"],
      },
      { sessions, concurrency: 1 },
    );

    expect(result.state).toBe("completed");
    expect(result.doneFiles).toBe(2);
    expect(state.copyDataCalls).toBe(2);
    expect(state.fsetstatCalls).toBe(2);
    expect(state.readCalls).toBe(0);
    expect(state.writeCalls).toBe(0);
    expect(state.files.get("/dest/a.bin")?.data.toString()).toBe("alpha-payload");
    expect(state.files.get("/dest/b.bin")?.data.toString()).toBe("beta-payload");
    expect(state.releases.every((broken) => !broken)).toBe(true);
  });

  test("falls back to streaming on OP_UNSUPPORTED (code 8), cleans staging, and caches per-endpoint", async () => {
    const { sessions, state } = createMockSftpSession({ supportCopyData: false, unsupportedMode: "code8", concurrency: 1 });
    state.files.set("/src/one.bin", { data: Buffer.from("first-file"), mode: 0o644, mtime: 1_700_000_000 });
    state.files.set("/src/two.bin", { data: Buffer.from("second-file"), mode: 0o644, mtime: 1_700_000_000 });

    const result = await runQueue(
      makeEndpoint,
      {
        from: { kind: "sftp", sessionId: "s1" },
        to: { kind: "sftp", sessionId: "s1" },
        sourceBase: "/src",
        destDir: "/dest",
        names: ["one.bin", "two.bin"],
      },
      { sessions, concurrency: 1 },
    );

    expect(result.state).toBe("completed");
    expect(result.doneFiles).toBe(2);
    // Cached after the first OP_UNSUPPORTED: second file never calls ext_copy_data.
    expect(state.copyDataCalls).toBe(1);
    expect(state.unlinked.length).toBe(1);
    expect(state.readCalls).toBeGreaterThan(0);
    expect(state.writeCalls).toBeGreaterThan(0);
    expect(state.files.get("/dest/one.bin")?.data.toString()).toBe("first-file");
    expect(state.files.get("/dest/two.bin")?.data.toString()).toBe("second-file");
    expect(state.releases.every((broken) => !broken)).toBe(true);
  });
});

describe("S3 copyFile and bounded multipart UploadPartCopy", () => {
  test("same-session S3 copy uses CopyObjectCommand without GetObject or Upload", async () => {
    const objects = new Map<string, Buffer>([["src/report.bin", Buffer.from("s3-server-side-data")]]);
    const commands: string[] = [];
    const client = {
      async send<T>(command: object): Promise<T> {
        const name = (command as { constructor: { name: string } }).constructor.name;
        const input = (command as { input: Record<string, unknown> }).input;
        commands.push(name);
        switch (name) {
          case "HeadObjectCommand": {
            const body = objects.get(String(input.Key));
            if (!body) throw Object.assign(new Error("Not Found"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
            return { ContentLength: body.length, ETag: '"e1"', LastModified: new Date(1_700_000_000_000) } as T;
          }
          case "ListObjectsV2Command": {
            const prefix = String(input.Prefix ?? "");
            const contents = [...objects.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .map(([Key, buf]) => ({ Key, Size: buf.length, LastModified: new Date(1_700_000_000_000) }));
            return { KeyCount: contents.length, Contents: contents, CommonPrefixes: [], IsTruncated: false } as T;
          }
          case "PutObjectCommand":
            objects.set(String(input.Key), Buffer.alloc(0));
            return {} as T;
          case "CopyObjectCommand": {
            const sourceKey = String(input.CopySource)
              .split("/")
              .slice(1)
              .map((s) => decodeURIComponent(s))
              .join("/");
            const body = objects.get(sourceKey)!;
            objects.set(String(input.Key), Buffer.from(body));
            return {} as T;
          }
          case "DeleteObjectCommand":
            objects.delete(String(input.Key));
            return {} as T;
          default:
            throw new Error(`Unexpected S3 command: ${name}`);
        }
      },
    };

    const sessions = {
      status: () => "connected",
      protocol: () => "s3",
      transferConcurrency: () => 2,
      s3Session: () => ({ client, target: { bucket: "test-bucket", location: locationFor("") } }),
      noteFailure: () => {},
    } as unknown as SessionManager;

    const uploadCalls: string[] = [];
    const result = await runQueue(
      () =>
        new S3Endpoint(sessions, "s3-1", () => {
          uploadCalls.push("upload");
          throw new Error("Should not stream upload for same-session S3 copy");
        }),
      {
        from: { kind: "sftp", sessionId: "s3-1" },
        to: { kind: "sftp", sessionId: "s3-1" },
        sourceBase: "/src",
        destDir: "/dest",
        names: ["report.bin"],
      },
      { sessions },
    );

    expect(result.state).toBe("completed");
    expect(uploadCalls).toEqual([]);
    expect(commands).toContain("CopyObjectCommand");
    expect(commands).not.toContain("GetObjectCommand");
    expect(objects.get("dest/report.bin")?.toString()).toBe("s3-server-side-data");
  });

  test("multipart UploadPartCopy runs with bounded concurrency and preserves part order", async () => {
    const partSize = 5 * 1024 * 1024;
    const totalSize = partSize * 6 + 1024;
    let inFlight = 0;
    let maxInFlight = 0;
    let completedParts: { PartNumber: number; ETag?: string }[] = [];

    const client = {
      async send<T>(command: object): Promise<T> {
        const name = (command as { constructor: { name: string } }).constructor.name;
        const input = (command as { input: Record<string, unknown> }).input;
        if (name === "HeadObjectCommand") return { ContentLength: totalSize, LastModified: new Date() } as T;
        if (name === "CreateMultipartUploadCommand") return { UploadId: "mp-1" } as T;
        if (name === "UploadPartCopyCommand") {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 10));
          inFlight--;
          return { CopyPartResult: { ETag: `"etag-${input.PartNumber}"` } } as T;
        }
        if (name === "CompleteMultipartUploadCommand") {
          completedParts = (input.MultipartUpload as { Parts: { PartNumber: number; ETag?: string }[] }).Parts;
          return {} as T;
        }
        throw new Error(`Unexpected command: ${name}`);
      },
    };

    await copyObject(client, "bucket", "huge.bin", "huge-copy.bin", { singleCopyLimit: 0, partSize });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(completedParts.map((p) => p.PartNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });
});

describe("WebDAV COPY fast copy", () => {
  const ROOT = "/dav";
  const AUTH = `Basic ${Buffer.from("alice:secret").toString("base64")}`;

  class CopyDavServer {
    readonly dirs = new Set<string>([ROOT, `${ROOT}/src`, `${ROOT}/dest`]);
    readonly files = new Map<string, { body: Buffer; mtime: number }>();
    readonly methods: string[] = [];
    copyStatus: number | null = null;
    server: Server;
    port = 0;

    constructor() {
      this.server = createServer((req, res) => void this.handle(req, res));
    }

    async start(): Promise<void> {
      await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
      this.port = (this.server.address() as AddressInfo).port;
    }

    stop(): Promise<void> {
      this.server.closeAllConnections();
      return new Promise((resolve) => this.server.close(() => resolve()));
    }

    private key(url: string): string {
      const p = decodeURIComponent(new URL(url, "http://x").pathname);
      return p.length > 1 ? p.replace(/\/$/, "") : p;
    }

    private propXml(p: string): string {
      const file = this.files.get(p);
      const href = p.split("/").map(encodeURIComponent).join("/") + (this.dirs.has(p) ? "/" : "");
      const props = file
        ? `<D:resourcetype/><D:getcontentlength>${file.body.length}</D:getcontentlength><D:getlastmodified>${new Date(file.mtime).toUTCString()}</D:getlastmodified>`
        : "<D:resourcetype><D:collection/></D:resourcetype>";
      return `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
    }

    private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const method = req.method ?? "";
      this.methods.push(method);
      const send = (status: number): void => {
        res.writeHead(status, { "Content-Length": 0 });
        res.end();
      };
      if (req.headers.authorization !== AUTH) return send(401);
      const p = this.key(req.url ?? "/");
      const exists = this.dirs.has(p) || this.files.has(p);
      if (method === "PROPFIND") {
        if (!exists) return send(404);
        const depth =
          req.headers.depth === "0"
            ? []
            : [...this.dirs, ...this.files.keys()].filter((k) => k !== p && k.slice(0, k.lastIndexOf("/")) === p);
        const xml = `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${[p, ...depth].map((k) => this.propXml(k)).join("")}</D:multistatus>`;
        res.writeHead(207, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }
      if (method === "COPY") {
        if (this.copyStatus !== null) return send(this.copyStatus);
        const file = this.files.get(p);
        if (!file) return send(404);
        const to = this.key(String(req.headers.destination));
        const replacing = this.files.has(to);
        if (replacing && req.headers.overwrite === "F") return send(412);
        this.files.set(to, { body: Buffer.from(file.body), mtime: file.mtime });
        return send(replacing ? 204 : 201);
      }
      if (method === "MOVE") {
        const file = this.files.get(p);
        if (!file) return send(404);
        const to = this.key(String(req.headers.destination));
        const replacing = this.files.has(to);
        this.files.delete(p);
        this.files.set(to, file);
        return send(replacing ? 204 : 201);
      }
      if (method === "GET") {
        const file = this.files.get(p);
        if (!file) return send(404);
        res.writeHead(200, { "Content-Length": file.body.length });
        res.end(file.body);
        return;
      }
      if (method === "PUT") {
        this.files.set(p, { body, mtime: 1_700_000_000_000 });
        return send(201);
      }
      if (method === "DELETE") {
        this.files.delete(p);
        return send(204);
      }
      send(405);
    }
  }

  test("uses HTTP COPY on same-session WebDAV copy without GET or PUT", async () => {
    const dav = new CopyDavServer();
    dav.files.set(`${ROOT}/src/doc.txt`, { body: Buffer.from("webdav-copy-body"), mtime: 1_700_000_000_000 });
    await dav.start();
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    try {
      const { sessionId } = await manager.connect({
        protocol: "webdav",
        host: "127.0.0.1",
        port: dav.port,
        username: "alice",
        auth: { method: "password", password: "secret" },
        webdav: { root: ROOT },
      });
      const result = await runQueue(
        makeEndpoint,
        {
          from: { kind: "sftp", sessionId },
          to: { kind: "sftp", sessionId },
          sourceBase: "/src",
          destDir: "/dest",
          names: ["doc.txt"],
        },
        { sessions: manager, concurrency: 1 },
      );

      expect(result.state).toBe("completed");
      expect(dav.methods).toContain("COPY");
      expect(dav.methods).not.toContain("GET");
      expect(dav.methods).not.toContain("PUT");
      expect(dav.files.get(`${ROOT}/dest/doc.txt`)?.body.toString()).toBe("webdav-copy-body");
    } finally {
      manager.disconnectAll();
      await dav.stop();
    }
  });

  for (const status of [405, 501] as const) {
    test(`falls back to streaming on HTTP ${status} and caches unsupported per-endpoint`, async () => {
      const dav = new CopyDavServer();
      dav.copyStatus = status;
      dav.files.set(`${ROOT}/src/a.txt`, { body: Buffer.from("first"), mtime: 1_700_000_000_000 });
      dav.files.set(`${ROOT}/src/b.txt`, { body: Buffer.from("second"), mtime: 1_700_000_000_000 });
      await dav.start();
      const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
      try {
        const { sessionId } = await manager.connect({
          protocol: "webdav",
          host: "127.0.0.1",
          port: dav.port,
          username: "alice",
          auth: { method: "password", password: "secret" },
          webdav: { root: ROOT },
        });
        const endpoint = new WebDavEndpoint(manager, sessionId);
        const result = await runQueue(
          () => endpoint,
          {
            from: { kind: "sftp", sessionId },
            to: { kind: "sftp", sessionId },
            sourceBase: "/src",
            destDir: "/dest",
            names: ["a.txt", "b.txt"],
          },
          { sessions: manager, concurrency: 1 },
        );

        expect(result.state).toBe("completed");
        // Cached after first 405/501: only 1 COPY request issued across 2 files.
        expect(dav.methods.filter((m) => m === "COPY")).toHaveLength(1);
        expect(dav.methods.filter((m) => m === "GET")).toHaveLength(2);
        expect(dav.methods.filter((m) => m === "PUT")).toHaveLength(2);
        expect(dav.files.get(`${ROOT}/dest/a.txt`)?.body.toString()).toBe("first");
        expect(dav.files.get(`${ROOT}/dest/b.txt`)?.body.toString()).toBe("second");
      } finally {
        manager.disconnectAll();
        await dav.stop();
      }
    });
  }
});

// The stand-in server runs its commands in /bin/sh.
describe.skipIf(isWindows)("SCP server-side copyFile", () => {
  const HOST_KEY = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "pem" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  }).privateKey;

  async function withScpServer(
    fn: (ctx: { manager: SessionManager; sessionId: string; root: string; scripts: string[] }) => Promise<void>,
  ): Promise<void> {
    const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-scp-copy-")));
    const scripts: string[] = [];
    const server = new SshServer({ hostKeys: [HOST_KEY] }, (client) => {
      client.on("authentication", (ctx) => ctx.accept());
      client.on("error", () => {});
      client.on("ready", () => {
        client.on("session", (acceptSession) => {
          const session = acceptSession();
          session.on("sftp", (_accept, reject) => reject());
          session.on("exec", (accept, _reject, info) => {
            const channel = accept();
            const child = spawn("/bin/sh", ["-c", info.command], { cwd: root });
            let stdinText = "";
            child.stdin.on("error", () => {});
            channel.on("data", (chunk: Buffer) => {
              stdinText += chunk.toString("utf8");
              child.stdin.write(chunk);
            });
            channel.on("end", () => {
              scripts.push(stdinText);
              child.stdin.end();
            });
            child.stdout.on("data", (chunk: Buffer) => channel.write(chunk));
            child.stderr.on("data", (chunk: Buffer) => channel.stderr.write(chunk));
            child.on("close", (code) => {
              channel.exit(code ?? 1);
              channel.end();
            });
            channel.on("close", () => child.kill());
          });
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    try {
      const profile: ConnectProfile = {
        protocol: "scp",
        host: "127.0.0.1",
        port,
        username: "crane",
        auth: { method: "password", password: "secret" },
        concurrency: 1,
      };
      const { sessionId } = await manager.connect(profile);
      await fn({ manager, sessionId, root, scripts });
    } finally {
      manager.disconnectAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  test("same-session SCP copy runs cp -P server-side at concurrency=1 and rejects symlinks", async () => {
    await withScpServer(async ({ manager, sessionId, root, scripts }) => {
      const srcDir = join(root, "src");
      const destDir = join(root, "dest");
      await fs.mkdir(srcDir);
      await fs.mkdir(destDir);
      const weirdName = "it's a file.bin";
      const srcFile = join(srcDir, weirdName);
      await fs.writeFile(srcFile, Buffer.from("scp-server-side-data"));
      await fs.chmod(srcFile, 0o640);
      const fixedMtime = new Date(1_700_000_000_000);
      await fs.utimes(srcFile, fixedMtime, fixedMtime);

      const result = await runQueue(
        makeEndpoint,
        {
          from: { kind: "sftp", sessionId },
          to: { kind: "sftp", sessionId },
          sourceBase: srcDir,
          destDir,
          names: [weirdName],
        },
        { sessions: manager, concurrency: 1 },
      );

      expect(result.state).toBe("completed");
      expect(scripts.some((s) => s.includes("cp -P --"))).toBe(true);
      expect(scripts.some((s) => s.includes("exec scp -p"))).toBe(false);

      const destFile = join(destDir, weirdName);
      expect((await fs.readFile(destFile)).toString()).toBe("scp-server-side-data");
      const st = await fs.stat(destFile);
      expect(st.mode & 0o777).toBe(0o640);

      // Symlink safety: copyFile refuses a symlink source instead of following it.
      const linkPath = join(srcDir, "link.bin");
      await fs.symlink(srcFile, linkPath);
      const endpoint = makeEndpoint(manager, { kind: "sftp", sessionId });
      await expect(endpoint.copyFile!(linkPath, join(destDir, "part.crane-part"), {} as CopyFileOptions)).rejects.toMatchObject(
        { code: "EINVAL" },
      );
    });
  });
});
