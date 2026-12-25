import type { ConnectProfile, ConnectionProtocol } from "../src/shared/sftp/sftp.types";
import type { TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import { Readable } from "node:stream";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { runRecoveryScenarios } from "./recovery-scenarios";
import { tmpdir } from "node:os";

const CHUNK = 8 * 1024 * 1024;
const profiles: { protocol: ConnectionProtocol; port: number; remotePath: string; tlsRejectUnauthorized?: boolean }[] = [
  { protocol: "sftp", port: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222), remotePath: "/home/crane" },
  { protocol: "ftp", port: Number(process.env.CRANE_TEST_FTP_PORT ?? 2121), remotePath: "/" },
  { protocol: "ftps", port: Number(process.env.CRANE_TEST_FTPS_PORT ?? 2122), remotePath: "/", tlsRejectUnauthorized: false },
];
const records = new Map<string, (job: TransferJobSnapshot) => void>();
const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: (event) => queue.handleSessionStatus(event) });
const service = new RemoteFiles(sessions);
let activeSessionId = "";
const starts: number[] = [];
const queue = new TransferQueue(
  sessions,
  {
    onUpdate: () => {},
    onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
    record: (job) => records.get(job.id)?.(job),
  },
  7,
  (manager, ref) => {
    const endpoint = makeEndpoint(manager, ref);
    if (ref.kind !== "local") return endpoint;
    const read = endpoint.createReadStream.bind(endpoint);
    endpoint.createReadStream = async (p, options) => {
      if (!p.endsWith("/large.bin") || options?.end == null) return read(p, options);
      starts.push(options?.start ?? 0);
      if (starts.length > 1) return read(p, options);
      const inner = await read(p, options);
      return Readable.from(
        (async function* () {
          let emitted = 0;
          for await (const chunk of inner) {
            emitted += chunk.length;
            yield chunk;
            if (emitted > CHUNK) break;
          }
          await new Promise((resolve) => setTimeout(resolve, 2000));
          if (process.env.CRANE_TEST_DISCONNECT === "1") {
            const internal = sessions as unknown as { sessions: Map<string, { adapter: { client: { destroy(): void } } }> };
            internal.sessions.get(activeSessionId)!.adapter.client.destroy();
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          throw Object.assign(new Error("Injected connection reset after checkpoint"), { code: "ECONNRESET" });
        })(),
      );
    };
    return endpoint;
  },
);
function run(request: TransferRequest): Promise<TransferJobSnapshot> {
  return new Promise((resolve, reject) => {
    const id = queue.enqueue({ ...request, verification: "sha256" });
    const timer = setTimeout(
      () => {
        queue.cancel(id);
        reject(new Error(`Transfer deadline exceeded: ${id}`));
      },
      Number(process.env.CRANE_TEST_TRANSFER_TIMEOUT_MS ?? 180_000),
    );
    records.set(id, (job) => {
      clearTimeout(timer);
      records.delete(id);
      if (job.state !== "completed") reject(new Error(JSON.stringify(job)));
      else {
        assert.equal(job.verification, "sha256");
        resolve(job);
      }
    });
  });
}
function digest(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
const root = await fs.mkdtemp(`${tmpdir()}/crane-real-transfers-`);
try {
  for (const profile of profiles) {
    if (process.env.CRANE_TEST_PROTOCOL && profile.protocol !== process.env.CRANE_TEST_PROTOCOL) continue;
    const config: ConnectProfile = {
      ...profile,
      host: "127.0.0.1",
      username: "crane",
      auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
      concurrency: 1,
    };
    const { sessionId, initialPath } = await sessions.connect(config);
    activeSessionId = sessionId;
    const ref = { kind: "sftp" as const, sessionId };
    const remote = `${initialPath === "/" ? "" : initialPath}/.crane-transfers-${Date.now()}`;
    const source = `${root}/${profile.protocol}`;
    const download = `${root}/${profile.protocol}-download`;
    await fs.mkdir(`${source}/tree/empty`, { recursive: true });
    const count = Number(process.env.CRANE_TEST_FILE_COUNT ?? 12);
    const expected = new Map<string, Buffer>([["readonly.txt", Buffer.from("read-only source")]]);
    for (let i = 0; i < count; i++) expected.set(`file-${i}`, Buffer.alloc(i * 37, i % 256));
    if (profile.protocol === "sftp" && process.env.CRANE_TEST_LARGE_FILE !== "0")
      expected.set("large.bin", Buffer.alloc(CHUNK * 2 + 39001, 37));
    for (const [name, data] of expected) await fs.writeFile(`${source}/tree/${name}`, data);
    await fs.chmod(`${source}/tree/readonly.txt`, 0o400);
    try {
      const request: TransferRequest = {
        from: { kind: "local" },
        to: ref,
        sourceBase: source,
        destDir: remote,
        names: ["tree"],
      };
      const uploaded = await run(request);
      console.log(`✓ ${profile.protocol}: uploaded ${uploaded.doneFiles} files`);
      assert.equal(uploaded.doneFiles, expected.size);
      await run({ ...request, sourceBase: `${source}/tree`, destDir: `${remote}/tree`, names: ["file-1"] });
      const result = await run({ from: ref, to: { kind: "local" }, sourceBase: remote, destDir: download, names: ["tree"] });
      assert.equal(result.doneBytes, uploaded.doneBytes);
      for (const [name, data] of expected)
        assert.equal(digest(await fs.readFile(`${download}/tree/${name}`)), digest(data), `${profile.protocol}: ${name}`);
      assert((await fs.stat(`${download}/tree/empty`)).isDirectory());
      await Promise.all(
        [1, 2].map((n) =>
          run({
            from: ref,
            to: ref,
            sourceBase: `${remote}/tree`,
            destDir: `${remote}/copy-${n}`,
            names: ["file-1", "file-2"],
          }),
        ),
      );
      if (expected.has("large.bin"))
        assert(
          starts.length >= 2 && starts[0] === 0 && starts[starts.length - 1] > 0,
          `large.bin must resume at a confirmed offset after the injected failure: ${starts}`,
        );
      console.log(
        `✓ ${profile.protocol}: ${expected.size} files round-trip with SHA-256 equality, empty folder, replacement, concurrent jobs and same-session copy at concurrency=1`,
      );
    } finally {
      await service.remove(sessionId, remote).catch(() => {});
      sessions.disconnect(sessionId);
    }
  }
} finally {
  sessions.disconnectAll();
  await fs.rm(root, { recursive: true, force: true });
}
// Quit or kill mid-copy, then recover in a new process, between the local disk and
// each server and between servers. A CRANE_TEST_PROTOCOL filter keeps only its own.
await runRecoveryScenarios(
  process.env.CRANE_TEST_PROTOCOL ? [process.env.CRANE_TEST_PROTOCOL] : profiles.map((profile) => profile.protocol),
);
console.log("Transfer queue integration verification passed.");
