import type {
  ComparisonEntry,
  ComparisonRefusal,
  ComparisonRequest,
  ComparisonStartResult,
  ComparisonSummary,
} from "@shared/comparison/comparison.types";
import {
  type ComparisonSideResolver,
  DirectoryComparisons,
  type ResolvedComparisonSide,
  sessionSideResolver,
} from "./directory-comparison";
import { type EndpointStat, type TransferEndpoint, makeEndpoint } from "./transfer/transfer-endpoint";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { describe, expect, test } from "bun:test";
import type { ConnectionProtocol } from "@shared/sftp/sftp.types";
import { PART_SUFFIX } from "@shared/transfer/transfer.constants";
import type { PreparedCopy } from "./transfer/transfer-queue";
import type { SessionManager } from "./sftp/session-manager";
import { join } from "node:path";
import { tmpdir } from "node:os";

// ---------------------------------------------------------------------------
// In-memory endpoint double. Every mutating method throws, so a passing
// comparison proves the scan never asked to write.

type FakeNode =
  | { type: "file"; size: number; mtimeMs: number; version?: { size: number; mtimeMs: number } }
  | { type: "dir"; children: Record<string, FakeNode>; listError?: () => Error }
  | { type: "symlink"; children?: Record<string, FakeNode> }
  | { type: "special" };

const WRITE_METHODS = ["mkdirp", "createWriteStream", "setMeta", "renameReplacing", "removeFile", "createReadStream"] as const;

const T = Date.UTC(2026, 0, 1, 12, 0, 30, 500);

function file(size: number, mtimeMs = T, version?: { size: number; mtimeMs: number }): FakeNode {
  return { type: "file", size, mtimeMs, ...(version ? { version } : {}) };
}

function dir(children: Record<string, FakeNode> = {}, listError?: () => Error): FakeNode {
  return { type: "dir", children, ...(listError ? { listError } : {}) };
}

function codeError(code: string | number, message = `error ${code}`): () => Error {
  return () => Object.assign(new Error(message), { code });
}

class FakeEndpoint implements TransferEndpoint {
  writes: string[] = [];
  listed: string[] = [];
  versions: string[] = [];
  inFlight = 0;
  maxInFlight = 0;
  /** Hold listings until released, to observe concurrency and cancellation. */
  gate: Promise<void> | null = null;
  delayMs = 0;
  /** Throw from listEntries for a path this many more times. */
  flaky = new Map<string, { times: number; error: () => Error }>();
  withVersions: boolean;

  constructor(
    private mount: string,
    private tree: FakeNode,
    options: { withVersions?: boolean } = {},
  ) {
    this.withVersions = options.withVersions ?? false;
    for (const method of WRITE_METHODS) {
      (this as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        this.writes.push(`${method}(${String(args[0])})`);
        throw new Error(`write attempted: ${method}`);
      };
    }
    if (!this.withVersions) (this as { fileVersion?: unknown }).fileVersion = undefined;
  }

  mkdirp!: TransferEndpoint["mkdirp"];
  createReadStream!: TransferEndpoint["createReadStream"];
  createWriteStream!: TransferEndpoint["createWriteStream"];
  setMeta!: TransferEndpoint["setMeta"];
  renameReplacing!: TransferEndpoint["renameReplacing"];
  removeFile!: TransferEndpoint["removeFile"];
  dispose(): void {
    // Holds no resources.
  }

  private find(path: string): FakeNode | null {
    if (path !== this.mount && !path.startsWith(this.mount === "/" ? "/" : `${this.mount}/`)) return null;
    const rest = path.slice(this.mount.length).split("/").filter(Boolean);
    let node: FakeNode = this.tree;
    for (const name of rest) {
      if (node.type !== "dir") return null;
      const child: FakeNode | undefined = node.children[name];
      if (!child) return null;
      node = child;
    }
    return node;
  }

  private static stat(node: FakeNode): EndpointStat {
    switch (node.type) {
      case "file":
        return { size: node.size, mtimeMs: node.mtimeMs, mode: 0o100644, isDir: false, isSymlink: false };
      case "dir":
        return { size: 0, mtimeMs: T, mode: 0o040755, isDir: true, isSymlink: false };
      case "symlink":
        return { size: 0, mtimeMs: T, mode: 0o120777, isDir: false, isSymlink: true };
      case "special":
        return { size: 0, mtimeMs: T, mode: 0o010644, isDir: false, isSymlink: false };
    }
  }

  private async track<R>(fn: () => R): Promise<R> {
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      if (this.gate) await this.gate;
      if (this.delayMs) await Bun.sleep(this.delayMs);
      return fn();
    } finally {
      this.inFlight--;
    }
  }

  statOrNull(p: string): Promise<EndpointStat | null> {
    return this.track(() => {
      const node = this.find(p);
      return node ? FakeEndpoint.stat(node) : null;
    });
  }

  listEntries(p: string): Promise<{ name: string; stat: EndpointStat }[]> {
    this.listed.push(p);
    return this.track(() => {
      const flaky = this.flaky.get(p);
      if (flaky && flaky.times > 0) {
        flaky.times--;
        throw flaky.error();
      }
      const node = this.find(p);
      if (!node) throw Object.assign(new Error(`No such file: ${p}`), { code: "ENOENT" });
      if (node.type !== "dir") throw new Error(`Not a directory: ${p}`);
      if (node.listError) throw node.listError();
      return Object.entries(node.children).map(([name, child]) => ({ name, stat: FakeEndpoint.stat(child) }));
    });
  }

  fileVersion(p: string): Promise<{ size: number; mtimeMs: number }> {
    this.versions.push(p);
    return this.track(() => {
      const node = this.find(p);
      if (!node || node.type !== "file") throw new Error(`Source disappeared: ${p}`);
      return node.version ?? { size: node.size, mtimeMs: node.mtimeMs };
    });
  }
}

/** A side whose resolver hands back a prepared endpoint. */
function side(endpoint: FakeEndpoint, root: string, overrides: Partial<ResolvedComparisonSide> = {}): ResolvedComparisonSide {
  return {
    endpoint,
    root,
    identity: "local",
    limiterKey: "local",
    concurrency: 8,
    listingPrecisionMs: 1,
    preciseVersions: false,
    ...overrides,
  };
}

function resolver(source: ResolvedComparisonSide, destination: ResolvedComparisonSide): ComparisonSideResolver {
  return async (_side, role) => (role === "source" ? source : destination);
}

const REQUEST: ComparisonRequest = {
  source: { ref: { kind: "local" }, path: "/src" },
  destination: { ref: { kind: "local" }, path: "/dst" },
};

async function settle(service: DirectoryComparisons, id: string): Promise<ComparisonSummary> {
  for (let i = 0; i < 2000; i++) {
    const summary = service.summary(id);
    if (summary.status !== "scanning") return summary;
    await Bun.sleep(1);
  }
  throw new Error("comparison did not settle");
}

function started(result: ComparisonStartResult): ComparisonSummary {
  if (!result.ok) throw new Error(`refused: ${result.reason} ${result.message}`);
  return result.summary;
}

function rows(service: DirectoryComparisons, id: string): Map<string, ComparisonEntry> {
  const out = new Map<string, ComparisonEntry>();
  for (let offset = 0; ; offset += 1000) {
    const page = service.page(id, offset, 1000);
    for (const entry of page.entries) out.set(entry.relPath, entry);
    if (offset + 1000 >= page.total) return out;
  }
}

async function compare(
  source: ResolvedComparisonSide,
  destination: ResolvedComparisonSide,
): Promise<{ service: DirectoryComparisons; summary: ComparisonSummary; rows: Map<string, ComparisonEntry> }> {
  const service = new DirectoryComparisons(resolver(source, destination));
  const { comparisonId } = started(await service.start(REQUEST));
  const summary = await settle(service, comparisonId);
  return { service, summary, rows: rows(service, comparisonId) };
}

function classes(map: Map<string, ComparisonEntry>): Record<string, string> {
  return Object.fromEntries(
    [...map.values()].map((e) => [e.relPath, e.reason ? `${e.classification}:${e.reason}` : e.classification]),
  );
}

// ---------------------------------------------------------------------------

describe("classification with a write-refusing endpoint", () => {
  test("nested, empty, hidden, symlinked, special, and staged entries are classified without writes", async () => {
    const src = new FakeEndpoint(
      "/src",
      dir({
        "same.txt": file(10),
        "bigger.txt": file(20),
        "newer.txt": file(10, T + 5000),
        "only-src.txt": file(1),
        ".hidden": file(3),
        conflict: file(1),
        "empty-src-only": dir(),
        "empty-both": dir(),
        tree: dir({ a: dir({ b: dir({ "deep.txt": file(7) }) }), "c.txt": file(2) }),
        shared: dir({ "inner.txt": file(4), "inner-new.txt": file(4) }),
        link: { type: "symlink", children: { "never-read": file(1) } },
        fifo: { type: "special" },
        [`partial${PART_SUFFIX}`]: file(99),
      }),
    );
    const dst = new FakeEndpoint(
      "/dst",
      dir({
        "same.txt": file(10),
        "bigger.txt": file(10),
        "newer.txt": file(10),
        "only-dst.txt": file(1),
        "only-dst-dir": dir({ "not-descended.txt": file(1) }),
        conflict: dir(),
        "empty-both": dir(),
        shared: dir({ "inner.txt": file(4) }),
        [`a${PART_SUFFIX}`]: file(1),
        [`b${PART_SUFFIX}`]: file(1),
      }),
    );
    const { summary, rows: result } = await compare(side(src, "/src"), side(dst, "/dst"));

    expect(summary.status).toBe("complete");
    expect(summary.executable).toBe(true);
    expect(classes(result)).toEqual({
      "same.txt": "same-metadata",
      "bigger.txt": "changed",
      "newer.txt": "changed",
      "only-src.txt": "source-only",
      ".hidden": "source-only",
      conflict: "type-conflict",
      "empty-src-only": "source-only",
      "empty-both": "matched-directory",
      tree: "source-only",
      "tree/a": "source-only",
      "tree/a/b": "source-only",
      "tree/a/b/deep.txt": "source-only",
      "tree/c.txt": "source-only",
      shared: "matched-directory",
      "shared/inner.txt": "same-metadata",
      "shared/inner-new.txt": "source-only",
      link: "symlink",
      fifo: "unknown:special-file",
      "only-dst.txt": "destination-only",
      "only-dst-dir": "destination-only",
    });
    expect(summary.excludedStaging).toEqual({ source: 1, destination: 2 });
    expect(summary.includesHidden).toBe(true);
    expect(summary.followsSymlinks).toBe(false);
    expect(summary.counts["source-only"]).toBe(9);
    expect(summary.total).toBe(result.size);
    expect([...result.values()].map((e) => e.id).sort((a, b) => a - b)).toEqual([...Array(result.size).keys()]);

    // Links are reported, never followed; destination-only folders are not descended.
    expect(src.listed).not.toContain("/src/link");
    expect(dst.listed).not.toContain("/dst/only-dst-dir");
    expect(src.writes).toEqual([]);
    expect(dst.writes).toEqual([]);
    expect(() => src.mkdirp("/src/x")).toThrow("write attempted");
  });

  test("missing modification times make equal-size files unknown, never equal", async () => {
    const src = new FakeEndpoint("/src", dir({ a: file(5, 0), b: file(5, T), c: file(6, 0) }));
    const dst = new FakeEndpoint("/dst", dir({ a: file(5, T), b: file(5, 0), c: file(5, 0) }));
    const { rows: result } = await compare(side(src, "/src"), side(dst, "/dst"));
    expect(classes(result)).toEqual({ a: "unknown:missing-timestamp", b: "unknown:missing-timestamp", c: "changed" });
    expect(result.get("a")?.source?.mtimeMs).toBeNull();
  });

  test("times compare at the coarser side's precision, and FTP listing times are refined", async () => {
    const local = new FakeEndpoint("/src", dir({ a: file(5, T), b: file(5, T), c: file(5, T) }));
    const minute = Math.floor(T / 60_000) * 60_000;
    const ftp = new FakeEndpoint(
      "/dst",
      dir({
        // Listing shows minutes; fileVersion (MDTM) shows seconds.
        a: file(5, minute, { size: 5, mtimeMs: Math.floor(T / 1000) * 1000 }),
        b: file(5, minute, { size: 5, mtimeMs: Math.floor(T / 1000) * 1000 - 1000 }),
        c: file(5, minute, { size: 6, mtimeMs: Math.floor(T / 1000) * 1000 }),
      }),
      { withVersions: true },
    );
    const remote = { identity: "host:ftp", limiterKey: "session:ftp", concurrency: 1, listingPrecisionMs: 60_000 };
    const { summary, rows: result } = await compare(
      side(local, "/src"),
      side(ftp, "/dst", { ...remote, preciseVersions: true }),
    );
    expect(classes(result)).toEqual({ a: "same-metadata", b: "changed", c: "changed" });
    expect(result.get("a")?.destination?.timePrecisionMs).toBe(1000);
    expect(summary.timePrecisionMs).toBe(1000);
    expect(ftp.versions.length).toBe(3);

    // Without precise versions the minute precision is disclosed.
    const coarse = new FakeEndpoint("/dst", dir({ a: file(5, minute) }));
    const second = await compare(
      side(new FakeEndpoint("/src", dir({ a: file(5, T) })), "/src"),
      side(coarse, "/dst", { ...remote, preciseVersions: false }),
    );
    expect(classes(second.rows)).toEqual({ a: "same-metadata" });
    expect(second.summary.timePrecisionMs).toBe(60_000);
  });

  test("invalid names and case or Unicode collisions are blocked, and dot entries are ignored", async () => {
    const src = new FakeEndpoint(
      "/src",
      dir({
        ".": dir(),
        "..": dir(),
        "bad\nname": file(1),
        Readme: file(1),
        "caf\u00e9": file(1),
        Docs: dir({ x: file(1) }),
      }),
    );
    const dst = new FakeEndpoint("/dst", dir({ README: file(1), "cafe\u0301": file(1), docs: dir() }));
    const { summary, rows: result } = await compare(side(src, "/src"), side(dst, "/dst"));
    expect(classes(result)).toEqual({
      "bad\nname": "unknown:invalid-name",
      Readme: "unknown:name-collision",
      README: "unknown:name-collision",
      "caf\u00e9": "unknown:name-collision",
      "cafe\u0301": "unknown:name-collision",
      Docs: "unknown:name-collision",
      docs: "unknown:name-collision",
    });
    // Colliding folders are not descended.
    expect(src.listed).toEqual(["/src"]);
    expect(summary.status).toBe("complete");
  });
});

describe("names this computer cannot store", () => {
  const WINDOWS = process.platform === "win32";

  test("are blocked when copying to this computer only", async () => {
    const tree = (): FakeEndpoint => new FakeEndpoint("/src", dir({ "..\\evil": file(1), "a:b": file(1), ok: file(1) }));
    const local = { ref: { kind: "local" as const }, path: "/dst" };
    const server = { ref: { kind: "sftp" as const, sessionId: "x" }, path: "/dst" };
    const scan = async (destination: typeof local | typeof server): Promise<Record<string, string>> => {
      const service = new DirectoryComparisons(async (_side, role) =>
        role === "source" ? side(tree(), "/src") : side(new FakeEndpoint("/dst", dir()), "/dst", { identity: "other" }),
      );
      const source = { ref: { kind: "sftp" as const, sessionId: "s" }, path: "/src" };
      const { comparisonId } = started(await service.start({ source, destination }));
      await settle(service, comparisonId);
      return classes(rows(service, comparisonId));
    };
    const copyable = { "..\\evil": "source-only", "a:b": "source-only", ok: "source-only" };
    expect(await scan(server)).toEqual(copyable);
    expect(await scan(local)).toEqual(
      WINDOWS ? { ...copyable, "..\\evil": "unknown:invalid-name", "a:b": "unknown:invalid-name" } : copyable,
    );
  });
});

describe("unreadable and changing trees", () => {
  test("permission, not-found, and network failures stay distinct and never read as absent", async () => {
    const src = new FakeEndpoint(
      "/src",
      dir({
        locked: dir({ "secret.txt": file(1) }, codeError("EACCES", "permission denied")),
        "both-locked": dir({}, codeError("EACCES", "Permission denied")),
        gone: dir({}, codeError("ENOENT", "No such file")),
        "ftp-550": dir({}, codeError(550, "550 Failed to change directory")),
        "flaky-net": dir({}, codeError("ECONNRESET", "socket hang up")),
        "ok.txt": file(1),
      }),
    );
    const dst = new FakeEndpoint(
      "/dst",
      dir({ "dest-locked": dir(), "dest-locked-match": dir({}, codeError("EPERM")), "both-locked": dir() }),
    );
    // A destination folder that the source also has, but whose listing fails.
    (src as unknown as { tree: { children: Record<string, FakeNode> } }).tree.children["dest-locked-match"] = dir({
      "x.txt": file(1),
    });
    const { summary, rows: result } = await compare(side(src, "/src"), side(dst, "/dst"));
    expect(classes(result)).toEqual({
      locked: "unknown:permission-denied",
      "both-locked": "unknown:permission-denied",
      gone: "unknown:not-found",
      "ftp-550": "unknown:read-failed",
      "flaky-net": "unknown:read-failed",
      "ok.txt": "source-only",
      "dest-locked": "destination-only",
      "dest-locked-match": "unknown:permission-denied",
    });
    expect(result.get("dest-locked-match")?.message).toContain("destination folder could not be read");
    expect(result.has("locked/secret.txt")).toBe(false);
    expect(result.has("dest-locked-match/x.txt")).toBe(false);
    expect(summary.status).toBe("complete");
  });

  test("an entry vanishing mid-listing is retried once, then reported unknown without failing the scan", async () => {
    const src = new FakeEndpoint("/src", dir({ busy: dir({ a: file(1) }), steady: dir({ b: file(1) }), c: file(1) }));
    const dst = new FakeEndpoint("/dst", dir());
    src.flaky.set("/src/busy", { times: 2, error: () => new Error("Source disappeared: /src/busy/tmp") });
    src.flaky.set("/src/steady", { times: 1, error: () => new Error("Source disappeared: /src/steady/tmp") });
    const { summary, rows: result } = await compare(side(src, "/src"), side(dst, "/dst"));
    expect(classes(result)).toEqual({
      busy: "unknown:changed-during-scan",
      steady: "source-only",
      "steady/b": "source-only",
      c: "source-only",
    });
    expect(result.get("busy")?.message).toContain("/src/busy/tmp");
    expect(summary.status).toBe("complete");
    expect(summary.executable).toBe(true);
  });

  test("a root that cannot be listed fails the scan and is never executable", async () => {
    const src = new FakeEndpoint("/src", dir({}, codeError("EACCES", "permission denied")));
    const { summary } = await compare(side(src, "/src"), side(new FakeEndpoint("/dst", dir()), "/dst"));
    expect(summary.status).toBe("failed");
    expect(summary.executable).toBe(false);
    expect(summary.error).toContain("permission denied");
  });

  test("a missing or non-folder root is refused before scanning", async () => {
    const src = new FakeEndpoint("/src", dir());
    const service = new DirectoryComparisons(resolver(side(src, "/nope"), side(new FakeEndpoint("/dst", dir()), "/dst")));
    const result = (await service.start(REQUEST)) as ComparisonRefusal;
    expect(result).toMatchObject({ ok: false, reason: "root-unavailable", side: "source" });
    expect(src.listed).toEqual([]);
  });
});

describe("refusals before any read", () => {
  const cases: [string, string, string, Partial<ResolvedComparisonSide>, string][] = [
    ["identical roots", "/data/a", "/data/a", {}, "same-folder"],
    ["identical roots differing by case", "/data/A", "/data/a", {}, "same-folder"],
    ["destination inside source", "/data", "/data/sub", {}, "overlapping-folders"],
    ["source inside destination", "/data/sub/deeper", "/data", {}, "overlapping-folders"],
    ["filesystem root", "/", "/data", {}, "overlapping-folders"],
  ];
  for (const [label, a, b, overrides, reason] of cases) {
    test(label, async () => {
      const ep = new FakeEndpoint("/", dir({ data: dir({ a: dir(), sub: dir({ deeper: dir() }) }) }));
      const service = new DirectoryComparisons(resolver(side(ep, a), side(ep, b, overrides)));
      expect(await service.start(REQUEST)).toMatchObject({ ok: false, reason });
      expect(ep.listed).toEqual([]);
    });
  }

  test("siblings with a shared prefix and different filesystems are allowed", async () => {
    const ep = new FakeEndpoint("/", dir({ data: dir(), "data-2": dir() }));
    const sibling = new DirectoryComparisons(resolver(side(ep, "/data"), side(ep, "/data-2")));
    expect((await sibling.start(REQUEST)).ok).toBe(true);
    const other = new DirectoryComparisons(resolver(side(ep, "/data"), side(ep, "/data", { identity: "host:remote" })));
    expect((await other.start(REQUEST)).ok).toBe(true);
  });

  test("malformed requests are refused", async () => {
    const service = new DirectoryComparisons(async () => {
      throw new Error("resolver must not run");
    });
    for (const bad of [null, {}, { source: { ref: { kind: "ftp" }, path: "/" }, destination: REQUEST.destination }]) {
      expect(await service.start(bad as unknown as ComparisonRequest)).toMatchObject({ ok: false, reason: "invalid-path" });
    }
  });
});

describe("session side resolver", () => {
  function sessions(table: Record<string, { protocol: ConnectionProtocol; host?: string; status?: string }>): SessionManager {
    const get = (id: string): { protocol: ConnectionProtocol; host?: string; status?: string } => {
      const s = table[id];
      if (!s) throw new Error("Unknown session");
      return s;
    };
    return {
      status: (id: string) => get(id).status ?? "connected",
      protocol: (id: string) => get(id).protocol,
      host: (id: string) => get(id).host ?? "Example.COM",
    } as unknown as SessionManager;
  }

  test("S3, SMB, and WebDAV are refused with a reason the UI can show", async () => {
    for (const protocol of ["s3", "smb", "webdav", "webdavs"] as ConnectionProtocol[]) {
      const resolve = sessionSideResolver(sessions({ x: { protocol } }));
      const result = await resolve({ ref: { kind: "sftp", sessionId: "x" }, path: "/data" }, "destination");
      expect(result).toMatchObject({ ok: false, reason: "unsupported-protocol", protocol, side: "destination" });
      expect((result as ComparisonRefusal).message).toMatch(/not available/);
    }
  });

  test("local, SFTP, SCP, FTP, and FTPS resolve with one request per remote session", async () => {
    for (const protocol of ["sftp", "scp", "ftp", "ftps", "ftps-implicit"] as ConnectionProtocol[]) {
      const resolve = sessionSideResolver(sessions({ x: { protocol } }));
      const result = (await resolve(
        { ref: { kind: "sftp", sessionId: "x" }, path: "/data/" },
        "source",
      )) as ResolvedComparisonSide;
      expect(result.concurrency).toBe(1);
      expect(result.limiterKey).toBe("session:x");
      expect(result.identity).toBe("host:example.com");
      expect(result.root).toBe("/data");
      expect(result.sessionId).toBe("x");
      expect(result.preciseVersions).toBe(protocol.startsWith("ftp"));
    }
    const local = await sessionSideResolver(sessions({}), async (p) => p)({ ref: { kind: "local" }, path: "/tmp" }, "source");
    expect(local).toMatchObject({ identity: "local", root: "/tmp" });
  });

  test("relative or traversing paths and disconnected sessions are refused", async () => {
    const resolve = sessionSideResolver(sessions({ down: { protocol: "sftp", status: "reconnecting" } }));
    for (const path of ["relative/path", "/a/../b", "/a\0b"]) {
      expect(await resolve({ ref: { kind: "local" }, path }, "source")).toMatchObject({ reason: "invalid-path" });
    }
    expect(await resolve({ ref: { kind: "sftp", sessionId: "down" }, path: "/" }, "source")).toMatchObject({
      reason: "not-connected",
    });
    expect(await resolve({ ref: { kind: "sftp", sessionId: "missing" }, path: "/" }, "source")).toMatchObject({
      reason: "not-connected",
    });
  });

  test("two sessions to the same host are treated as one filesystem", async () => {
    const table = sessions({ a: { protocol: "sftp", host: "Server" }, b: { protocol: "ftp", host: "server" } });
    const service = new DirectoryComparisons(sessionSideResolver(table));
    const result = await service.start({
      source: { ref: { kind: "sftp", sessionId: "a" }, path: "/srv/data" },
      destination: { ref: { kind: "sftp", sessionId: "b" }, path: "/srv/data/backup" },
    });
    expect(result).toMatchObject({ ok: false, reason: "overlapping-folders" });
  });
});

describe("concurrency, cancellation, and disconnection", () => {
  function wideTree(width: number): FakeNode {
    return dir(Object.fromEntries(Array.from({ length: width }, (_, i) => [`d${i}`, dir({ f: file(1) })])));
  }

  test("remote sides keep one request in flight per session, shared across sides and comparisons", async () => {
    const remote = new FakeEndpoint("/", dir({ src: wideTree(12), dst: wideTree(12) }));
    remote.delayMs = 2;
    const shared = { identity: "host:a", limiterKey: "session:a", concurrency: 1 };
    const service = new DirectoryComparisons(
      resolver(side(remote, "/src", shared), side(remote, "/dst", { ...shared, identity: "host:b" })),
    );
    const one = started(await service.start(REQUEST)).comparisonId;
    const two = started(await service.start(REQUEST)).comparisonId;
    expect((await settle(service, one)).status).toBe("complete");
    expect((await settle(service, two)).status).toBe("complete");
    expect(remote.maxInFlight).toBe(1);

    const local = new FakeEndpoint("/", dir({ src: wideTree(40), dst: wideTree(40) }));
    local.delayMs = 2;
    await compare(side(local, "/src"), side(local, "/dst", { identity: "other" }));
    expect(local.maxInFlight).toBeGreaterThan(1);
    expect(local.maxInFlight).toBeLessThanOrEqual(8);
  });

  test("cancel drops queued reads, ignores late results, and never becomes executable", async () => {
    const src = new FakeEndpoint("/src", wideTree(20));
    const dst = new FakeEndpoint("/dst", wideTree(20));
    const progress: ComparisonSummary[] = [];
    let open!: () => void;
    const remote = { identity: "host:r", limiterKey: "session:r", concurrency: 1 };
    const service = new DirectoryComparisons(
      resolver(side(src, "/src", remote), side(dst, "/dst", { ...remote, identity: "x" })),
      {
        onProgress: (s) => progress.push(s),
      },
    );
    src.delayMs = 3;
    dst.delayMs = 3;
    const id = started(await service.start(REQUEST)).comparisonId;
    // Let a few listings finish, then hold the next one in flight.
    await Bun.sleep(10);
    src.gate = new Promise((resolve) => (open = resolve));
    await Bun.sleep(5);
    const before = service.summary(id).total;
    const listedBefore = src.listed.length + dst.listed.length;

    const canceled = service.cancel(id);
    expect(canceled.status).toBe("canceled");
    expect(canceled.executable).toBe(false);
    open();
    await Bun.sleep(20);

    const after = service.summary(id);
    expect(after.status).toBe("canceled");
    expect(after.executable).toBe(false);
    expect(after.total).toBe(before);
    // The scan really was interrupted: a full run has 40 rows.
    expect(after.total).toBeLessThan(40);
    // Only the requests already in flight ran; nothing queued was issued.
    expect(src.listed.length + dst.listed.length).toBeLessThanOrEqual(listedBefore + 1);
    expect(progress.at(-1)?.status).toBe("canceled");
    expect(service.cancel(id).status).toBe("canceled");
  });

  test("a disconnect invalidates scanning and finished comparisons that use the session", async () => {
    const src = new FakeEndpoint("/src", wideTree(5));
    let open!: () => void;
    src.gate = new Promise((resolve) => (open = resolve));
    const dst = new FakeEndpoint("/dst", wideTree(5));
    const remote = { identity: "host:r", limiterKey: "session:r", concurrency: 1, sessionId: "r" };
    const service = new DirectoryComparisons(resolver(side(src, "/src"), side(dst, "/dst", remote)));
    const startPromise = service.start(REQUEST);
    await Bun.sleep(1);
    open();
    src.gate = new Promise((resolve) => (open = resolve));
    const id = started(await startPromise).comparisonId;

    service.handleSessionStatus({ sessionId: "other", status: "disconnected" });
    expect(service.summary(id).status).toBe("scanning");
    service.handleSessionStatus({ sessionId: "r", status: "reconnecting" });
    open();
    src.gate = null;
    await Bun.sleep(10);
    expect(service.summary(id)).toMatchObject({ status: "disconnected", executable: false });

    // A comparison that completed is invalidated too.
    const done = started(await service.start(REQUEST)).comparisonId;
    expect((await settle(service, done)).executable).toBe(true);
    service.handleSessionStatus({ sessionId: "r", status: "connected" });
    expect(service.summary(done).executable).toBe(true);
    service.handleSessionStatus({ sessionId: "r", status: "disconnected" });
    expect(service.summary(done)).toMatchObject({ status: "disconnected", executable: false });
  });

  test("pages are bounded and released comparisons are gone", async () => {
    const src = new FakeEndpoint("/src", dir(Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`f${i}`, file(1)]))));
    const { service, summary } = await compare(side(src, "/src"), side(new FakeEndpoint("/dst", dir()), "/dst"));
    const id = summary.comparisonId;
    const first = service.page(id, 0, 5000);
    expect(first.entries.length).toBe(1000);
    expect(first.total).toBe(1500);
    expect(service.page(id, 1400, 500).entries.map((e) => e.id)).toEqual([...Array(100).keys()].map((i) => i + 1400));
    service.release(id);
    expect(() => service.summary(id)).toThrow("no longer exists");
    expect(() => service.page(id, 0, 10)).toThrow("no longer exists");
  });
});

describe("real local folders", () => {
  test("hidden files, symlinks, staging files, and unreadable folders on disk; neither tree changes", async () => {
    const base = await mkdtemp(join(tmpdir(), "crane-compare-"));
    try {
      const src = join(base, "src");
      const dst = join(base, "dst");
      await mkdir(join(src, "nested", "empty"), { recursive: true });
      await mkdir(join(src, "locked"), { recursive: true });
      await mkdir(dst, { recursive: true });
      await writeFile(join(src, ".env"), "x");
      await writeFile(join(src, "nested", "a.txt"), "abc");
      await writeFile(join(src, "locked", "inside.txt"), "x");
      await writeFile(join(src, `copy${PART_SUFFIX}`), "partial");
      await symlink(join(src, "nested"), join(src, "to-nested"), "junction");
      await writeFile(join(dst, "extra.txt"), "keep");
      await chmod(join(src, "locked"), 0o000);

      const snapshot = async (): Promise<string[]> =>
        [
          ...(await readdir(src, { recursive: true })).map((p) => `src/${p}`),
          ...(await readdir(dst, { recursive: true })).map((p) => `dst/${p}`),
        ].sort();
      await chmod(join(src, "locked"), 0o755);
      const before = await snapshot();
      await chmod(join(src, "locked"), 0o000);

      const guard = <E extends object>(endpoint: E): E =>
        new Proxy(endpoint, {
          get(target, prop, receiver) {
            if ((WRITE_METHODS as readonly (string | symbol)[]).includes(prop)) {
              return () => {
                throw new Error(`write attempted: ${String(prop)}`);
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      const local = sessionSideResolver({} as SessionManager);
      const service = new DirectoryComparisons(async (s, role) => {
        const resolved = await local(s, role);
        return "ok" in resolved
          ? resolved
          : { ...resolved, endpoint: guard(makeEndpoint({} as SessionManager, { kind: "local" })) };
      });
      const id = started(
        await service.start({
          source: { ref: { kind: "local" }, path: src },
          destination: { ref: { kind: "local" }, path: dst },
        }),
      ).comparisonId;
      const summary = await settle(service, id);
      const result = classes(rows(service, id));

      expect(summary.status).toBe("complete");
      expect(result[".env"]).toBe("source-only");
      expect(result["nested"]).toBe("source-only");
      expect(result["nested/empty"]).toBe("source-only");
      expect(result["nested/a.txt"]).toBe("source-only");
      expect(result["to-nested"]).toBe("symlink");
      expect(result["to-nested/a.txt"]).toBeUndefined();
      expect(result["extra.txt"]).toBe("destination-only");
      expect(summary.excludedStaging.source).toBe(1);
      // Root can read anything, and Windows has no such modes, so only assert the unreadable case when it applies.
      if (process.platform !== "win32" && process.getuid?.() !== 0) expect(result["locked"]).toBe("unknown:permission-denied");

      await chmod(join(src, "locked"), 0o755);
      expect(await snapshot()).toEqual(before);

      // A symlinked alias of the same folder is refused as the same folder.
      await symlink(src, join(base, "alias"), "junction");
      expect(
        await service.start({
          source: { ref: { kind: "local" }, path: src },
          destination: { ref: { kind: "local" }, path: join(base, "alias") },
        }),
      ).toMatchObject({ ok: false, reason: "same-folder" });
    } finally {
      await chmod(join(base, "src", "locked"), 0o755).catch(() => {});
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("executing a comparison", () => {
  const tree = (): { src: FakeEndpoint; dst: FakeEndpoint } => ({
    src: new FakeEndpoint(
      "/src",
      dir({ a: dir({ keep: file(3), skip: file(4), sub: dir({ deep: file(5) }) }), empty: dir(), changed: file(9, T + 5000) }),
    ),
    dst: new FakeEndpoint("/dst", dir({ changed: file(2), extra: file(1) })),
  });

  async function ready(
    resolve?: ComparisonSideResolver,
  ): Promise<{ service: DirectoryComparisons; id: string; ids: (...paths: string[]) => number[] }> {
    const { src, dst } = tree();
    const service = new DirectoryComparisons(resolve ?? resolver(side(src, "/src"), side(dst, "/dst")));
    const id = started(await service.start(REQUEST)).comparisonId;
    expect((await settle(service, id)).executable).toBe(true);
    const byPath = rows(service, id);
    return { service, id, ids: (...paths) => paths.map((p) => byPath.get(p)!.id) };
  }

  const never = (): string => {
    throw new Error("must not enqueue");
  };

  test("enqueues exactly the selected files and the folders they need, then forgets the comparison", async () => {
    const { service, id, ids } = await ready();
    const copies: PreparedCopy[] = [];
    const result = await service.execute(
      { comparisonId: id, direction: REQUEST, rowIds: ids("a/keep", "empty", "changed") },
      (copy) => {
        copies.push(copy);
        return "t1";
      },
    );
    expect(result).toEqual({ ok: true, jobId: "t1", filesCreated: 1, filesReplaced: 1, foldersCreated: 2, totalBytes: 12 });
    expect(copies).toHaveLength(1);
    const [copy] = copies;
    expect(copy).toMatchObject({ sourceRoot: "/src", destRoot: "/dst", from: { kind: "local" }, to: { kind: "local" } });
    expect(copy.dirs).toEqual([
      { relPath: "a", create: true },
      { relPath: "empty", create: true },
    ]);
    expect(copy.files.map((f) => [f.relPath, f.action, f.destination?.size ?? null])).toEqual([
      ["a/keep", "create", null],
      ["changed", "replace", 2],
    ]);
    expect(() => service.summary(id)).toThrow("no longer exists");
    expect(await service.execute({ comparisonId: id, direction: REQUEST, rowIds: ids("a/keep") }, never)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/already been used/),
    });
  });

  test("bad selections are refused whole and still use up the comparison", async () => {
    const cases: [string, (ids: (...p: string[]) => number[]) => unknown][] = [
      ["destination-only row", (ids) => ids("extra")],
      ["unknown id", () => [999]],
      ["non-integer id", () => [0.5]],
      ["not an array", () => "0"],
      ["empty selection", () => []],
    ];
    for (const [label, pick] of cases) {
      const { service, id, ids } = await ready();
      const result = await service.execute({ comparisonId: id, direction: REQUEST, rowIds: pick(ids) as number[] }, never);
      expect({ label, ok: result.ok }).toEqual({ label, ok: false });
      expect(() => service.summary(id)).toThrow("no longer exists");
    }
  });

  test("a different direction is refused", async () => {
    const { service, id, ids } = await ready();
    const swapped: ComparisonRequest = { source: REQUEST.destination, destination: REQUEST.source };
    expect(await service.execute({ comparisonId: id, direction: swapped, rowIds: ids("a/keep") }, never)).toMatchObject({
      ok: false,
      message: expect.stringMatching(/direction/),
    });
  });

  test("a disconnected or still-scanning comparison is refused", async () => {
    const { src, dst } = tree();
    const remote = { identity: "host:r", limiterKey: "session:r", concurrency: 1, sessionId: "r" };
    const service = new DirectoryComparisons(resolver(side(src, "/src"), side(dst, "/dst", remote)));
    const id = started(await service.start(REQUEST)).comparisonId;
    await settle(service, id);
    service.handleSessionStatus({ sessionId: "r", status: "disconnected" });
    expect(await service.execute({ comparisonId: id, direction: REQUEST, rowIds: [0] }, never)).toMatchObject({ ok: false });

    let open!: () => void;
    src.gate = new Promise((resolve) => (open = resolve));
    const starting = service.start(REQUEST);
    await Bun.sleep(1);
    open();
    src.gate = new Promise(() => {});
    const scanning = started(await starting).comparisonId;
    expect(service.summary(scanning).status).toBe("scanning");
    expect(await service.execute({ comparisonId: scanning, direction: REQUEST, rowIds: [0] }, never)).toMatchObject({
      ok: false,
    });
    expect(() => service.summary(scanning)).toThrow("no longer exists");
  });

  test("roots are resolved and checked again: moved or overlapping folders are refused", async () => {
    const { src, dst } = tree();
    const variants: [string, ResolvedComparisonSide][] = [
      ["destination now resolves inside the source", side(dst, "/src/a")],
      ["destination now resolves to the source", side(dst, "/src")],
      ["destination now on another host", side(dst, "/dst", { identity: "host:other" })],
    ];
    for (const [label, later] of variants) {
      let calls = 0;
      const changing: ComparisonSideResolver = async (_s, role) =>
        role === "source" ? side(src, "/src") : calls++ === 0 ? side(dst, "/dst") : later;
      const { service, id, ids } = await ready(changing);
      const result = await service.execute({ comparisonId: id, direction: REQUEST, rowIds: ids("a/keep") }, never);
      expect({ label, ok: result.ok }).toEqual({ label, ok: false });
    }

    let resolved = 0;
    const refusing: ComparisonSideResolver = async (_s, role) => {
      if (role === "source") return side(src, "/src");
      if (resolved++ === 0) return side(dst, "/dst");
      return { ok: false, reason: "not-connected", side: role, message: "The destination disconnected." };
    };
    const { service, id, ids } = await ready(refusing);
    expect(await service.execute({ comparisonId: id, direction: REQUEST, rowIds: ids("a/keep") }, never)).toEqual({
      ok: false,
      message: "The destination disconnected.",
    });
  });

  test("an enqueue failure is reported, not thrown", async () => {
    const { service, id, ids } = await ready();
    const result = await service.execute({ comparisonId: id, direction: REQUEST, rowIds: ids("a/keep") }, () => {
      throw new Error("Crane is closing; new transfers are not accepted");
    });
    expect(result).toEqual({ ok: false, message: "Crane is closing; new transfers are not accepted" });
  });
});
