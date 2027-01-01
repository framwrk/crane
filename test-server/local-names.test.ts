// Names a server may hold and this computer may not. On Windows a backslash in
// a name is a path separator, so a hostile server could write outside the
// destination folder; on macOS the same names are ordinary and must still copy.
import type { EndpointRef, TransferJobSnapshot } from "../src/shared/transfer/transfer.types";
import type { EndpointStat, TransferEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { type PreparedCopy, TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Readable } from "node:stream";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { tmpdir } from "node:os";

const windows = process.platform === "win32";
const REMOTE: EndpointRef = { kind: "sftp", sessionId: "s" };
const LOCAL: EndpointRef = { kind: "local" };
const sessions = { status: () => "connected", transferConcurrency: () => 2 } as unknown as SessionManager;

let root: string;
let dest: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "crane-names-")));
  dest = join(root, "a", "dest");
  await fs.mkdir(dest, { recursive: true });
});

afterEach(() => fs.rm(root, { recursive: true, force: true }));

/** A server whose /src lists exactly these paths; a null body is a folder. */
function server(tree: Record<string, string | null>): TransferEndpoint {
  const stat = (body: string | null): EndpointStat => ({
    size: body?.length ?? 0,
    mtimeMs: 1_700_000_000_000,
    mode: body === null ? 0o755 : 0o644,
    isDir: body === null,
    isSymlink: false,
  });
  const entries = new Map(Object.entries(tree).map(([rel, body]) => [`/src/${rel}`, body]));
  return {
    supportsRanges: false,
    statOrNull: async (p: string) => (entries.has(p) ? stat(entries.get(p)!) : null),
    listEntries: async (dir: string) =>
      [...entries]
        .filter(([p]) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/"))
        .map(([p, body]) => ({ name: p.slice(dir.length + 1), stat: stat(body) })),
    createReadStream: async (p: string) => Readable.from([Buffer.from(entries.get(p)!)]),
    dispose: () => {},
  } as unknown as TransferEndpoint;
}

function queueFor(remote: TransferEndpoint): { queue: TransferQueue; done: Promise<TransferJobSnapshot> } {
  let finish!: (job: TransferJobSnapshot) => void;
  const done = new Promise<TransferJobSnapshot>((resolve) => (finish = resolve));
  const queue = new TransferQueue(
    sessions,
    {
      onUpdate: (job) => {
        if (["completed", "failed", "canceled"].includes(job.state)) finish(job);
      },
      onConflict: () => {},
    },
    2,
    (_sessions, ref) => (ref.kind === "local" ? makeEndpoint(sessions, ref) : remote),
  );
  return { queue, done };
}

async function download(tree: Record<string, string | null>, names: string[]): Promise<TransferJobSnapshot> {
  const { queue, done } = queueFor(server(tree));
  queue.enqueue({ from: REMOTE, to: LOCAL, sourceBase: "/src", names, destDir: dest });
  return done;
}

async function written(): Promise<string[]> {
  const all = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return all
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(root.length + 1))
    .sort();
}

test.if(windows)("a listed name with backslashes cannot write outside the destination", async () => {
  const job = await download(
    { folder: null, "folder/..\\..\\..\\evil.txt": "pwned", "folder/good.txt": "fine", "..\\top.txt": "pwned" },
    ["folder", "..\\top.txt"],
  );
  expect(await written()).toEqual([join("a", "dest", "folder", "good.txt")]);
  expect(job.state).toBe("failed");
  expect(job.errors.map((e) => e.relPath).sort()).toEqual(["..\\top.txt", "folder/..\\..\\..\\evil.txt"]);
});

test.if(windows)("names Windows cannot store fail one by one, and the rest still copy", async () => {
  const job = await download(
    { d: null, "d/a:b.txt": "x", "d/NUL": "x", "d/ends.": "x", "d/sub?": null, "d/sub?/inner.txt": "x", "d/ok.txt": "ok" },
    ["d"],
  );
  expect(await written()).toEqual([join("a", "dest", "d", "ok.txt")]);
  expect(job.state).toBe("failed");
  expect(Object.fromEntries(job.errors.map((e) => [e.relPath, e.message]))).toEqual({
    "d/a:b.txt": "Windows can’t store this name because it contains “:”",
    "d/NUL": "Windows reserves this name for a device",
    "d/ends.": "Windows can’t store a name that is empty or ends with a dot or space",
    "d/sub?": "Windows can’t store this name because it contains “?”",
  });
});

test.if(!windows)("the same names copy unchanged where they are ordinary", async () => {
  const job = await download({ "a\\b:c.txt": "one", "ends.": "two" }, ["a\\b:c.txt", "ends."]);
  expect(job.state).toBe("completed");
  expect((await fs.readdir(dest)).sort()).toEqual(["a\\b:c.txt", "ends."]);
});

test.if(windows)("an upload cannot name a file outside its source folder", async () => {
  await fs.writeFile(join(root, "a", "secret.txt"), "secret");
  const { queue, done } = queueFor(server({}));
  queue.enqueue({ from: LOCAL, to: REMOTE, sourceBase: dest, names: ["..\\secret.txt"], destDir: "/up" });
  const job = await done;
  expect(job.state).toBe("failed");
  expect(job.errors[0].message).toBe("Invalid source name");
});

test.if(windows)("fixed copy lists are refused before anything is queued", () => {
  const { queue } = queueFor(server({}));
  const source = { size: 1, mtimeMs: 1, kind: "file", timePrecisionMs: 1 };
  const prepared = {
    from: REMOTE,
    to: LOCAL,
    sourceRoot: "/src",
    destRoot: dest,
    dirs: [],
    files: [{ relPath: "..\\evil.txt", source, destination: null }],
  } as unknown as PreparedCopy;
  expect(() => queue.enqueuePrepared(prepared)).toThrow("contains “\\”");
  expect(queue.snapshots()).toEqual([]);
});

test.if(windows)("a local copy accepts native paths and nested folders", async () => {
  const src = join(root, "src");
  await fs.mkdir(join(src, "in", "deep"), { recursive: true });
  await fs.writeFile(join(src, "in", "deep", "f.txt"), "hello");
  const { queue, done } = queueFor(server({}));
  queue.enqueue({ from: LOCAL, to: LOCAL, sourceBase: src, names: ["in"], destDir: dest });
  const job = await done;
  expect(job.errors).toEqual([]);
  expect(job.state).toBe("completed");
  expect(job.destDir).toBe(dest.replaceAll("\\", "/"));
  expect(await fs.readFile(join(dest, "in", "deep", "f.txt"), "utf8")).toBe("hello");
});
