import type { TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import { expect, test } from "bun:test";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { promises as fs } from "node:fs";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { tmpdir } from "node:os";

const sessions = { status: () => "connected", transferConcurrency: () => 3 } as unknown as SessionManager;

async function setup(): Promise<{
  source: string;
  dest: string;
  queue: TransferQueue;
  prompts: string[];
  done: (id: string) => Promise<TransferJobSnapshot>;
  cleanup: () => Promise<void>;
}> {
  const root = await fs.mkdtemp(`${tmpdir()}/crane-agent-policy-`);
  const source = `${root}/source`;
  const dest = `${root}/dest`;
  await fs.mkdir(source);
  await fs.mkdir(dest);
  const local = makeEndpoint(sessions, { kind: "local" });
  const prompts: string[] = [];
  const waiters = new Map<string, (s: TransferJobSnapshot) => void>();
  const queue: TransferQueue = new TransferQueue(
    sessions,
    {
      onUpdate: () => {},
      onConflict: (prompt) => {
        prompts.push(prompt.relPath);
        queue.resolveConflict(prompt.jobId, "skip", true);
      },
      record: (s) => waiters.get(s.id)?.(s),
    },
    3,
    () => local,
    () => ({ verification: "metadata" }),
  );
  return {
    source,
    dest,
    queue,
    prompts,
    done: (id) => new Promise((resolve) => waiters.set(id, resolve)),
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

const request = (source: string, dest: string): TransferRequest => ({
  from: { kind: "local" },
  to: { kind: "sftp", sessionId: "agent-session" },
  sourceBase: source,
  destDir: dest,
  names: ["a.txt"],
});

for (const [policy, expected] of [
  ["replace", "new"],
  ["skip", "old"],
] as const) {
  test(`an agent's ${policy} policy answers conflicts without asking the user`, async () => {
    const f = await setup();
    try {
      await fs.writeFile(`${f.source}/a.txt`, "new");
      await fs.writeFile(`${f.dest}/a.txt`, "old");
      const id = f.queue.enqueue(request(f.source, f.dest), { startedBy: "Claude Code", conflictPolicy: policy });
      const done = f.done(id);
      expect(f.queue.unfinishedUsing("agent-session")).toBe(1);
      const result = await done;
      expect(result.state).toBe("completed");
      expect(result.startedBy).toBe("Claude Code");
      expect(f.prompts).toEqual([]);
      expect(await fs.readFile(`${f.dest}/a.txt`, "utf8")).toBe(expected);
      expect(f.queue.unfinishedUsing("agent-session")).toBe(0);
      expect(f.queue.endpointsOf(id)?.to).toEqual({ kind: "sftp", sessionId: "agent-session" });
    } finally {
      await f.cleanup();
    }
  });
}

test("keepBoth keeps the existing file and writes a renamed copy", async () => {
  const f = await setup();
  try {
    await fs.writeFile(`${f.source}/a.txt`, "new");
    await fs.writeFile(`${f.dest}/a.txt`, "old");
    const id = f.queue.enqueue(request(f.source, f.dest), { startedBy: "Agent", conflictPolicy: "keepBoth" });
    expect((await f.done(id)).state).toBe("completed");
    const names = (await fs.readdir(f.dest)).sort();
    expect(names.length).toBe(2);
    expect(await fs.readFile(`${f.dest}/a.txt`, "utf8")).toBe("old");
    expect(f.prompts).toEqual([]);
  } finally {
    await f.cleanup();
  }
});

test("the user's own transfers still ask about conflicts and carry no agent name", async () => {
  const f = await setup();
  try {
    await fs.writeFile(`${f.source}/a.txt`, "new");
    await fs.writeFile(`${f.dest}/a.txt`, "old");
    const id = f.queue.enqueue(request(f.source, f.dest));
    const result = await f.done(id);
    expect(f.prompts).toEqual(["a.txt"]);
    expect(result.startedBy).toBeUndefined();
  } finally {
    await f.cleanup();
  }
});

test("a retried agent transfer keeps its agent name and conflict policy", async () => {
  const f = await setup();
  try {
    await fs.writeFile(`${f.source}/a.txt`, "new");
    await fs.writeFile(`${f.dest}/a.txt`, "old");
    const id = f.queue.enqueue(request(f.source, f.dest), { startedBy: "Claude Code", conflictPolicy: "replace" });
    f.queue.cancel(id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(f.queue.snapshots().find((s) => s.id === id)?.state).toBe("canceled");
    const retried = f.done(id);
    f.queue.retry(id);
    const result = await retried;
    expect(result.state).toBe("completed");
    expect(result.startedBy).toBe("Claude Code");
    expect(f.prompts).toEqual([]);
    expect(await fs.readFile(`${f.dest}/a.txt`, "utf8")).toBe("new");
  } finally {
    await f.cleanup();
  }
});
