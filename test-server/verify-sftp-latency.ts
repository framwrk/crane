/**
 * T15 latency/parallel row: one or more SFTP downloads at a chosen limit, with
 * the wire sampler from `verify-speed-limit.ts`. The delay is a label only; run
 * it against servers started with the matching fixed one-way delay, e.g.
 *
 *   CRANE_TEST_NETWORK=performant CRANE_TEST_DELAY_MS=40 \
 *     CRANE_TEST_JITTER_MS=0 CRANE_TEST_LOSS_PERCENT=0 docker compose up -d sftp ftp
 *
 * Env: CRANE_T15_FILES (default 1), CRANE_T15_SIZE_MB (default 16),
 *      CRANE_T15_LIMIT_MBPS (default 2, 0 = unlimited), CRANE_TEST_DELAY_MS.
 */
import type { TransferJobSnapshot, TransferRequest } from "../src/shared/transfer/transfer.types";
import { execFile, execFileSync } from "node:child_process";
import { type ConnectProfile } from "../src/shared/sftp/sftp.types";
import { SessionManager } from "../src/main/services/sftp/session-manager";
import { TransferQueue } from "../src/main/services/transfer/transfer-queue";
import { promises as fs } from "node:fs";
import { join } from "node:path";
import { makeEndpoint } from "../src/main/services/transfer/transfer-endpoint";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { transferRateLimiter } from "../src/main/services/transfer/transfer-rate-limiter";

const MB = 1_000_000;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const fmtMb = (bytes: number): string => (bytes / MB).toFixed(2);
const fmtRate = (bytes: number, ms: number): string => (bytes / MB / (ms / 1000)).toFixed(2);

const containerIds = new Map<string, string>();
function containerId(service: string): string {
  let id = containerIds.get(service);
  if (!id) {
    id = execFileSync("docker", ["compose", "ps", "-q", service], { encoding: "utf8", cwd: process.cwd() }).trim();
    if (!id) throw new Error(`Compose service ${service} is not running`);
    containerIds.set(service, id);
  }
  return id;
}

const execFileAsync = promisify(execFile);
const INTERNAL_INTERFACES = new Set(["lo", "crane-up", "crane-rx"]);

async function interfaceBytesAsync(service: "sftp" | "ftp"): Promise<number> {
  const { stdout: out } = await execFileAsync("docker", ["exec", containerId(service), "cat", "/proc/net/dev"], {
    encoding: "utf8",
  });
  let total = 0;
  for (const line of out.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (INTERNAL_INTERFACES.has(name)) continue;
    const fields = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
      .map(Number);
    if (fields.length < 9) continue;
    total += fields[0] + fields[8];
  }
  return total;
}

async function wireBytesAsync(): Promise<number> {
  const [sftp, ftp] = await Promise.all([interfaceBytesAsync("sftp"), interfaceBytesAsync("ftp")]);
  return sftp + ftp;
}

function largestOneSecond(samples: { t: number; bytes: number }[], from: number): number {
  let max = 0;
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].t < from) continue;
    const target = samples[i].t + 1000;
    let j = i + 1;
    while (j < samples.length && samples[j].t < target) j++;
    if (j >= samples.length) break;
    const a = samples[j - 1];
    const b = samples[j];
    const atTarget = a.bytes + ((b.bytes - a.bytes) * (target - a.t)) / (b.t - a.t);
    max = Math.max(max, atTarget - samples[i].bytes);
  }
  return max;
}

const sessions = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
const waiters = new Map<string, (job: TransferJobSnapshot) => void>();
const queue = new TransferQueue(
  sessions,
  {
    onUpdate: () => {},
    onConflict: (prompt) => queue.resolveConflict(prompt.jobId, "replace", true),
    record: (job) => waiters.get(job.id)?.(job),
  },
  Math.max(1, Number(process.env.CRANE_T15_CONCURRENCY ?? 8)),
  makeEndpoint,
  () => ({ verification: "metadata", stallTimeoutMs: 60_000 }),
);

function run(request: TransferRequest): Promise<TransferJobSnapshot> {
  return new Promise((resolve, reject) => {
    const id = queue.enqueue(request);
    const timer = setTimeout(() => {
      queue.cancel(id);
      reject(new Error(`deadline: ${id}`));
    }, 900_000);
    waiters.set(id, (job) => {
      clearTimeout(timer);
      waiters.delete(id);
      if (job.state !== "completed") reject(new Error(`${job.state}: ${JSON.stringify(job.errors)}`));
      else resolve(job);
    });
  });
}

const files = Math.max(1, Number(process.env.CRANE_T15_FILES ?? 1));
const sizeMb = Math.max(1, Number(process.env.CRANE_T15_SIZE_MB ?? 16));
const limitMbps = Math.max(0, Number(process.env.CRANE_T15_LIMIT_MBPS ?? 2));
const delayMs = Number(process.env.CRANE_TEST_DELAY_MS ?? 0);
const PAYLOAD = files * sizeMb * MB;
const names = Array.from({ length: files }, (_, i) => `lat-${String(i).padStart(2, "0")}.bin`);
const root = await fs.mkdtemp(`${tmpdir()}/crane-t15-lat-`);
try {
  const sftpProfile: ConnectProfile = {
    protocol: "sftp",
    host: "127.0.0.1",
    port: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222),
    username: "crane",
    auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
    concurrency: 8,
  };
  const sftp = await sessions.connect(sftpProfile);
  const sftpRef = { kind: "sftp" as const, sessionId: sftp.sessionId };
  const local = { kind: "local" as const };

  await fs.mkdir(join(root, "files"));
  await Promise.all(names.map((n) => fs.writeFile(join(root, "files", n), Buffer.alloc(sizeMb * MB, 9))));
  execFileSync("docker", ["exec", containerId("sftp"), "rm", "-rf", "/home/crane/t15-lat"], { stdio: "ignore" });
  execFileSync("docker", ["compose", "cp", join(root, "files"), "sftp:/home/crane/t15-lat"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });

  transferRateLimiter.setRate(limitMbps > 0 ? limitMbps * MB : null);
  const before = await wireBytesAsync();
  const start = Date.now();
  const samples: { t: number; bytes: number }[] = [];
  let stop = false;
  const sampler = (async () => {
    while (!stop) {
      const bytes = await wireBytesAsync();
      samples.push({ t: Date.now(), bytes });
      await sleep(250);
    }
  })();
  await Promise.all(
    names.map((name) =>
      run({ from: sftpRef, to: local, sourceBase: "/home/crane/t15-lat", destDir: `${root}/down`, names: [name] }),
    ),
  );
  stop = true;
  await sampler;
  samples.push({ t: Date.now(), bytes: await wireBytesAsync() });
  const elapsed = Date.now() - start;
  const wire = (await wireBytesAsync()) - before;
  const maxSecond = largestOneSecond(samples, start + 2000);
  const limitLabel = limitMbps > 0 ? `${limitMbps} MB/s` : "unlimited";

  console.log(
    `SFTP ${files} x ${sizeMb} MB ${limitLabel} at ${delayMs} ms each way: ` +
      `${fmtRate(PAYLOAD, elapsed)} MB/s Crane, ${fmtMb(wire)} MB wire (${fmtRate(wire, elapsed)} MB/s), ` +
      `largest 1 s sample ${fmtMb(maxSecond)} MB after the first 2 s`,
  );
} finally {
  transferRateLimiter.setRate(null);
  sessions.disconnectAll();
  await fs.rm(root, { recursive: true, force: true });
}
