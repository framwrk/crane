// Compare Folders against real servers: each supported remote protocol as source
// and destination, local and remote, through the same comparison service and
// prepared queue path the app uses. Needs the Compose SFTP, SCP, FTP and FTPS
// servers, so it only runs with CRANE_TEST_SERVERS=1 (`bun run test:comparison`).
import type { ComparisonClassification, ComparisonEntry, ComparisonSide } from "../src/shared/comparison/comparison.types";
import type { ConnectProfile, ConnectionProtocol } from "../src/shared/sftp/sftp.types";
import {
  DirectoryComparisons,
  type ResolvedComparisonSide,
  sessionSideResolver,
} from "../src/main/services/directory-comparison";
import type { EndpointRef, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { SftpService } from "../src/main/services/sftp/sftp.service";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";

type Remote = Extract<ConnectionProtocol, "sftp" | "scp" | "ftp" | "ftps">;
const REMOTES: Remote[] = ["sftp", "scp", "ftp", "ftps"];
const enabled = process.env.CRANE_TEST_SERVERS === "1";
const TIMEOUT_MS = 120_000;
const password = process.env.CRANE_TEST_PASSWORD ?? "crane";
const ports: Record<Remote, number> = {
  sftp: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222),
  scp: Number(process.env.CRANE_SCP_TEST_PORT ?? 2223),
  ftp: Number(process.env.CRANE_TEST_FTP_PORT ?? 2121),
  ftps: Number(process.env.CRANE_TEST_FTPS_PORT ?? 2122),
};

function profile(protocol: Remote): ConnectProfile {
  return {
    protocol,
    host: "127.0.0.1",
    port: ports[protocol],
    username: "crane",
    auth: { method: "password", password },
    // Several transfer connections are allowed, so a scan that used more than one would show.
    concurrency: 4,
    ...(protocol === "ftps" ? { tlsRejectUnauthorized: false } : {}),
  };
}

/** A tree to write: file contents by relative path, or null for an empty folder. */
type Tree = Record<string, string | null>;

const run = randomUUID().slice(0, 8);
const records = new Map<string, (job: TransferJobSnapshot) => void>();
// Created only when enabled: constructing them must not touch the network.
let sessions!: SessionManager;
let service!: SftpService;
let queue!: TransferQueue;
let comparisons!: DirectoryComparisons;
let scratch = "";
const remoteSessions = new Map<Remote, { sessionId: string; home: string }>();
const remoteDirs: { sessionId: string; path: string }[] = [];
/** Endpoint calls in flight per remote session during scans, and the most seen at once. */
const inFlight = new Map<string, { now: number; peak: number }>();

function refOf(protocol: Remote | "local"): EndpointRef {
  return protocol === "local" ? { kind: "local" } : { kind: "sftp", sessionId: remoteSessions.get(protocol)!.sessionId };
}

/** The app's resolver, with each remote endpoint counted and slowed slightly so overlapping calls would be seen. */
function countingResolver(manager: SessionManager): ReturnType<typeof sessionSideResolver> {
  const base = sessionSideResolver(manager);
  return async (side, role) => {
    const resolved = await base(side, role);
    if ("ok" in resolved || !resolved.sessionId) return resolved;
    const key = resolved.sessionId;
    const inner = resolved.endpoint;
    const counted =
      <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        const slot = inFlight.get(key) ?? { now: 0, peak: 0 };
        inFlight.set(key, slot);
        slot.now++;
        slot.peak = Math.max(slot.peak, slot.now);
        try {
          await Bun.sleep(2);
          return await fn(...args);
        } finally {
          slot.now--;
        }
      };
    const endpoint: ResolvedComparisonSide["endpoint"] = {
      statOrNull: counted((p: string) => inner.statOrNull(p)),
      listEntries: counted((p: string) => inner.listEntries(p)),
      ...(inner.fileVersion ? { fileVersion: counted((p: string) => inner.fileVersion!(p)) } : {}),
    };
    return { ...resolved, endpoint };
  };
}

/** Whether copies onto this side keep the source's modification time. The FTP fixture (pure-ftpd) rejects MFMT. */
function keepsTimes(side: Remote | "local"): boolean {
  return side !== "ftp" && side !== "ftps";
}

/** A file's modification time as the side reports it, read with MDTM on FTP. */
async function mtimeOf(side: Remote | "local", path: string): Promise<Date> {
  if (side === "local") return (await fs.stat(path)).mtime;
  const endpoint = makeEndpoint(sessions, refOf(side));
  const mtimeMs = endpoint.fileVersion
    ? (await endpoint.fileVersion(path)).mtimeMs
    : (await endpoint.statOrNull(path))!.mtimeMs;
  return new Date(mtimeMs);
}

function settle(jobId: string): Promise<TransferJobSnapshot> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      queue.cancel(jobId);
      reject(new Error(`Transfer did not finish: ${jobId}`));
    }, TIMEOUT_MS);
    records.set(jobId, (job) => {
      clearTimeout(timer);
      records.delete(jobId);
      resolve(job);
    });
  });
}

async function writeLocal(base: string, tree: Tree): Promise<void> {
  await fs.mkdir(base, { recursive: true });
  for (const [rel, body] of Object.entries(tree)) {
    const path = join(base, rel);
    if (body === null) {
      await fs.mkdir(path, { recursive: true });
    } else {
      await fs.mkdir(join(path, ".."), { recursive: true });
      await fs.writeFile(path, body);
    }
  }
}

/** A fresh, empty folder on a side; remote folders are removed after the suite. */
async function freshDir(side: Remote | "local", label: string): Promise<string> {
  if (side === "local") {
    const path = join(scratch, `${label}-${randomUUID().slice(0, 6)}`);
    await fs.mkdir(path);
    return path;
  }
  const { sessionId, home } = remoteSessions.get(side)!;
  const path = `${home === "/" ? "" : home}/.crane-cmp-${run}-${label}-${randomUUID().slice(0, 6)}`;
  await makeEndpoint(sessions, refOf(side)).mkdirp(path);
  remoteDirs.push({ sessionId, path });
  return path;
}

/** Write a tree into a side's folder. Remote trees go up through an ordinary F5-style upload. */
async function seed(side: Remote | "local", dir: string, tree: Tree, mtime?: Date): Promise<void> {
  const staging = side === "local" ? dir : await fs.mkdtemp(join(scratch, "seed-"));
  await writeLocal(staging, tree);
  if (mtime) for (const rel of Object.keys(tree)) await fs.utimes(join(staging, rel), mtime, mtime);
  if (side === "local") return;
  const names = [...new Set(Object.keys(tree).map((rel) => rel.split("/")[0]))];
  if (names.length === 0) return;
  const jobId = queue.enqueue({ from: { kind: "local" }, to: refOf(side), sourceBase: staging, destDir: dir, names });
  const job = await settle(jobId);
  if (job.state !== "completed") throw new Error(`seeding ${side} failed: ${JSON.stringify(job.errors)}`);
}

/** Every path under a folder, read back through the app's browsing service or the local disk. */
async function readTree(side: Remote | "local", dir: string): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  const walk = async (path: string, prefix: string): Promise<void> => {
    if (side === "local") {
      for (const entry of await fs.readdir(path, { withFileTypes: true })) {
        const rel = prefix + entry.name;
        if (entry.isDirectory()) {
          out[rel] = null;
          await walk(join(path, entry.name), `${rel}/`);
        } else out[rel] = await fs.readFile(join(path, entry.name), "utf8");
      }
      return;
    }
    const { sessionId } = remoteSessions.get(side)!;
    for (const entry of (await service.list(sessionId, path)).entries) {
      if (entry.name === "." || entry.name === "..") continue;
      const rel = prefix + entry.name;
      if (entry.kind === "dir") {
        out[rel] = null;
        await walk(entry.path, `${rel}/`);
      } else out[rel] = (await service.readBytes(sessionId, entry.path, 1 << 20)).toString("utf8");
    }
  };
  await walk(dir, "");
  return out;
}

interface Compared {
  comparisonId: string;
  direction: { source: ComparisonSide; destination: ComparisonSide };
  rows: Map<string, ComparisonEntry>;
}

async function compare(
  source: Remote | "local",
  sourceDir: string,
  dest: Remote | "local",
  destDir: string,
): Promise<Compared> {
  const direction = { source: { ref: refOf(source), path: sourceDir }, destination: { ref: refOf(dest), path: destDir } };
  const started = await comparisons.start(direction);
  if (!started.ok) throw new Error(`comparison refused: ${started.message}`);
  const { comparisonId } = started.summary;
  const deadline = Date.now() + TIMEOUT_MS;
  while (comparisons.summary(comparisonId).status === "scanning") {
    if (Date.now() > deadline) throw new Error("comparison did not finish");
    await Bun.sleep(5);
  }
  const summary = comparisons.summary(comparisonId);
  if (summary.status !== "complete") throw new Error(`comparison ${summary.status}: ${summary.error}`);
  const rows = new Map<string, ComparisonEntry>();
  for (let offset = 0; offset < summary.total; offset += 1000) {
    for (const entry of comparisons.page(comparisonId, offset, 1000).entries) rows.set(entry.relPath, entry);
  }
  return { comparisonId, direction, rows };
}

function classes(compared: Compared): Record<string, ComparisonClassification> {
  return Object.fromEntries([...compared.rows].map(([rel, row]) => [rel, row.classification]));
}

async function copy(compared: Compared, ...relPaths: string[]): Promise<TransferJobSnapshot> {
  const rowIds = relPaths.map((rel) => {
    const row = compared.rows.get(rel);
    if (!row) throw new Error(`no row for ${rel}`);
    return row.id;
  });
  const result = await comparisons.execute(
    { comparisonId: compared.comparisonId, direction: compared.direction, rowIds },
    (c) => queue.enqueuePrepared(c),
  );
  if (!result.ok) throw new Error(`copy refused: ${result.message}`);
  return settle(result.jobId);
}

describe.skipIf(!enabled)("directory comparison against live servers", () => {
  beforeAll(async () => {
    scratch = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-comparison-")));
    sessions = new SessionManager({
      verifyHostKey: async () => true,
      onStatus: (event) => {
        queue.handleSessionStatus(event);
        comparisons.handleSessionStatus(event);
      },
    });
    service = new SftpService(sessions);
    queue = new TransferQueue(sessions, {
      onUpdate: () => {},
      onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
      record: (job) => records.get(job.id)?.(job),
    });
    comparisons = new DirectoryComparisons(countingResolver(sessions));
    for (const protocol of REMOTES) {
      const { sessionId, initialPath } = await sessions.connect(profile(protocol));
      remoteSessions.set(protocol, { sessionId, home: initialPath });
    }
  }, TIMEOUT_MS);

  afterAll(async () => {
    for (const { sessionId, path } of remoteDirs) await service.removeRecursive(sessionId, path).catch(() => {});
    sessions.disconnectAll();
    if (scratch) {
      // A failed partial-failure case may leave a read-only folder behind.
      await fs.chmod(scratch, 0o755).catch(() => {});
      for (const entry of await fs.readdir(scratch, { recursive: true }).catch(() => [])) {
        await fs.chmod(join(scratch, String(entry)), 0o755).catch(() => {});
      }
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }, TIMEOUT_MS);

  // Local to each remote, each remote to local, and remote to remote with every
  // protocol once as source and once as destination.
  const pairs: [Remote | "local", Remote | "local"][] = [
    ...REMOTES.map((r): [Remote | "local", Remote | "local"] => ["local", r]),
    ...REMOTES.map((r): [Remote | "local", Remote | "local"] => [r, "local"]),
    ["sftp", "ftp"],
    ["ftp", "scp"],
    ["scp", "ftps"],
    ["ftps", "sftp"],
  ];

  for (const [source, dest] of pairs) {
    test(
      `${source} → ${dest}: copies only the reviewed rows, then compares equal`,
      async () => {
        const sourceDir = await freshDir(source, "src");
        const destDir = await freshDir(dest, "dst");
        // Same bytes and time on both sides; different sizes make "changed" independent of time precision.
        // The FTP fixture has no MFMT, so an FTP side keeps its upload time and the other side borrows it.
        const fixed = [source, dest].find((side) => !keepsTimes(side));
        const first = fixed ?? source;
        const firstDir = first === source ? sourceDir : destDir;
        await seed(first, firstDir, { "same.txt": "same bytes" }, new Date(Date.UTC(2024, 5, 1, 12, 0, 0)));
        const sameTime = await mtimeOf(first, `${firstDir}/same.txt`);
        await seed(
          first === source ? dest : source,
          first === source ? destDir : sourceDir,
          { "same.txt": "same bytes" },
          sameTime,
        );
        // Old source times, so a copy that lost its time cannot match by landing in the same second.
        await seed(
          source,
          sourceDir,
          {
            "new.txt": "new file",
            ".hidden": "hidden file",
            "changed.txt": "the newer, longer version",
            "nested/deep/file.txt": "deep",
            "nested/skip.txt": "left behind",
            empty: null,
          },
          new Date(Date.UTC(2024, 5, 2, 8, 30, 0)),
        );
        await seed(dest, destDir, { "changed.txt": "old", "only-dest.txt": "keep me" });

        const before = await compare(source, sourceDir, dest, destDir);
        expect(classes(before)).toEqual({
          "same.txt": "same-metadata",
          "new.txt": "source-only",
          ".hidden": "source-only",
          "changed.txt": "changed",
          nested: "source-only",
          "nested/deep": "source-only",
          "nested/deep/file.txt": "source-only",
          "nested/skip.txt": "source-only",
          empty: "source-only",
          "only-dest.txt": "destination-only",
        });
        // Comparing wrote nothing.
        expect(Object.keys(await readTree(dest, destDir)).sort()).toEqual(["changed.txt", "only-dest.txt", "same.txt"]);

        const job = await copy(before, "new.txt", ".hidden", "changed.txt", "nested/deep/file.txt", "empty");
        expect(job.errors).toEqual([]);
        expect(job.state).toBe("completed");
        expect(job.fromComparison).toBe(true);
        expect(await readTree(dest, destDir)).toEqual({
          "same.txt": "same bytes",
          "new.txt": "new file",
          ".hidden": "hidden file",
          "changed.txt": "the newer, longer version",
          nested: null,
          "nested/deep": null,
          "nested/deep/file.txt": "deep",
          empty: null,
          "only-dest.txt": "keep me",
        });

        // A copy onto a server that cannot set times keeps the upload time, so it still reads as changed.
        const copied = keepsTimes(dest) ? "same-metadata" : "changed";
        const again = await compare(source, sourceDir, dest, destDir);
        expect(classes(again)).toEqual({
          "same.txt": "same-metadata",
          "new.txt": copied,
          ".hidden": copied,
          "changed.txt": copied,
          nested: "matched-directory",
          "nested/deep": "matched-directory",
          "nested/deep/file.txt": copied,
          "nested/skip.txt": "source-only",
          empty: "matched-directory",
          "only-dest.txt": "destination-only",
        });
        comparisons.release(again.comparisonId);
      },
      TIMEOUT_MS,
    );
  }

  for (const protocol of REMOTES) {
    test(
      `${protocol}: a scan keeps one request in flight on each session`,
      async () => {
        const sourceDir = await freshDir(protocol, "wide");
        const destDir = await freshDir("local", "wide");
        const tree: Tree = {};
        for (let i = 0; i < 6; i++) {
          tree[`folder-${i}/a.txt`] = `a${i}`;
          tree[`folder-${i}/b.txt`] = `bb${i}`;
          tree[`folder-${i}/inner/c.txt`] = `ccc${i}`;
        }
        await seed(protocol, sourceDir, tree);
        // Same sizes on the destination, so FTP refines each file's time with an extra request.
        await seed("local", destDir, Object.fromEntries(Object.entries(tree).map(([rel, body]) => [rel, body!.toUpperCase()])));
        const { sessionId } = remoteSessions.get(protocol)!;
        inFlight.delete(sessionId);
        const internal = sessions as unknown as {
          sessions: Map<string, { channels: { size: number } | null; ftpClients: { size: number } | null }>;
        };
        const pooledNow = (): number => {
          const session = internal.sessions.get(sessionId)!;
          return (protocol === "sftp" ? session.channels : session.ftpClients)?.size ?? 0;
        };
        const pooled = pooledNow();

        const compared = await compare(protocol, sourceDir, "local", destDir);
        expect(compared.rows.size).toBe(6 * 5);
        const calls = inFlight.get(sessionId)!;
        expect(calls.peak).toBe(1);
        // The pool holds at most one more connection than before: the scan never fanned out.
        expect(pooledNow() - pooled).toBeLessThanOrEqual(1);
        comparisons.release(compared.comparisonId);
      },
      TIMEOUT_MS,
    );
  }

  for (const protocol of REMOTES) {
    test(
      `local → ${protocol}: a source-only empty folder is created and nothing else`,
      async () => {
        const sourceDir = await freshDir("local", "empty-src");
        const destDir = await freshDir(protocol, "empty-dst");
        await seed("local", sourceDir, { "only/empty": null, "unselected.txt": "no" });
        const compared = await compare("local", sourceDir, protocol, destDir);
        expect(classes(compared)).toEqual({
          only: "source-only",
          "only/empty": "source-only",
          "unselected.txt": "source-only",
        });
        const job = await copy(compared, "only/empty");
        expect(job.state).toBe("completed");
        expect(job.totalFiles).toBe(0);
        expect(await readTree(protocol, destDir)).toEqual({ only: null, "only/empty": null });
      },
      TIMEOUT_MS,
    );
  }

  for (const protocol of REMOTES) {
    test(
      `local → ${protocol}: a stale preview stops the changed files and keeps the destination`,
      async () => {
        const sourceDir = await freshDir("local", "stale-src");
        const destDir = await freshDir(protocol, "stale-dst");
        await seed("local", sourceDir, {
          "edited.txt": "as compared",
          "appeared.txt": "from source",
          "replaced.txt": "newer and longer",
          "fine.txt": "fine",
        });
        await seed(protocol, destDir, { "replaced.txt": "old", "overwritten.txt": "x" });
        await seed("local", sourceDir, { "overwritten.txt": "source copy, longer" });
        const compared = await compare("local", sourceDir, protocol, destDir);
        expect(classes(compared)).toMatchObject({ "replaced.txt": "changed", "overwritten.txt": "changed" });

        // After the preview: the source is edited, a destination appears, and a destination is rewritten.
        await fs.writeFile(join(sourceDir, "edited.txt"), "edited after the preview");
        await seed(protocol, destDir, { "appeared.txt": "someone else's", "overwritten.txt": "rewritten meanwhile!" });

        const job = await copy(compared, "edited.txt", "appeared.txt", "replaced.txt", "overwritten.txt", "fine.txt");
        expect(job.state).toBe("failed");
        expect(job.errors.map((e) => e.relPath).sort()).toEqual(["appeared.txt", "edited.txt", "overwritten.txt"]);
        for (const error of job.errors) expect(error.message).toMatch(/has changed since the comparison/);
        expect(await readTree(protocol, destDir)).toEqual({
          "appeared.txt": "someone else's",
          "overwritten.txt": "rewritten meanwhile!",
          "replaced.txt": "newer and longer",
          "fine.txt": "fine",
        });
        // The used comparison cannot run again.
        const reused = await comparisons.execute(
          { comparisonId: compared.comparisonId, direction: compared.direction, rowIds: [] },
          (c) => queue.enqueuePrepared(c),
        );
        expect(reused).toMatchObject({ ok: false, message: expect.stringMatching(/already been used/) });
      },
      TIMEOUT_MS,
    );
  }

  for (const protocol of REMOTES) {
    test(
      `${protocol} → local: a partial failure, then comparing again finishes the job`,
      async () => {
        const sourceDir = await freshDir(protocol, "partial-src");
        const destDir = await freshDir("local", "partial-dst");
        await seed(protocol, sourceDir, { "ok.txt": "ok", "locked/inner.txt": "inner", "also.txt": "also" });
        await seed("local", destDir, { locked: null });
        // The destination folder exists but refuses new files.
        await fs.chmod(join(destDir, "locked"), 0o555);
        try {
          const first = await compare(protocol, sourceDir, "local", destDir);
          expect(classes(first)).toEqual({
            "ok.txt": "source-only",
            "also.txt": "source-only",
            locked: "matched-directory",
            "locked/inner.txt": "source-only",
          });
          const job = await copy(first, "ok.txt", "also.txt", "locked/inner.txt");
          expect(job.state).toBe("failed");
          expect(job.errors.map((e) => e.relPath)).toEqual(["locked/inner.txt"]);
          expect(await readTree("local", destDir)).toEqual({ "ok.txt": "ok", "also.txt": "also", locked: null });

          const second = await compare(protocol, sourceDir, "local", destDir);
          expect(classes(second)).toEqual({
            "ok.txt": "same-metadata",
            "also.txt": "same-metadata",
            locked: "matched-directory",
            "locked/inner.txt": "source-only",
          });

          await fs.chmod(join(destDir, "locked"), 0o755);
          const retry = await copy(second, "locked/inner.txt");
          expect(retry.state).toBe("completed");
          const third = await compare(protocol, sourceDir, "local", destDir);
          expect(Object.values(classes(third)).filter((c) => c !== "same-metadata" && c !== "matched-directory")).toEqual([]);
          comparisons.release(third.comparisonId);
        } finally {
          await fs.chmod(join(destDir, "locked"), 0o755).catch(() => {});
        }
      },
      TIMEOUT_MS,
    );
  }
});
