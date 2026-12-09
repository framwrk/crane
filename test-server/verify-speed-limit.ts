/**
 * T15: end-to-end speed-limit verification against the Compose SFTP and FTP
 * containers. Reports Crane's payload rate and the container interface bytes
 * (real wire traffic) for each scenario, including the R1 SFTP read-ahead.
 *
 * Prerequisites: `docker compose up -d sftp ftp` from this directory.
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

/**
 * The test server shapes uploads by redirecting them through a veth pair
 * (`crane-up`/`crane-rx`), so one upload crosses eth0 and both veth ends. Those
 * are internal forwarding hops, not wire traffic: counting them read 8.4 MB as
 * 25.4 MB. Only the container's external NICs count.
 */
const INTERNAL_INTERFACES = new Set(["lo", "crane-up", "crane-rx"]);

/**
 * Async on purpose: the wire sampler runs every 250 ms in this same process, so
 * a synchronous `docker exec` would block the event loop and starve the very
 * transfer it measures (a 2 MB/s SFTP download fell to 1.68 MB/s that way).
 */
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

function clearContainer(service: "sftp" | "ftp", ...paths: string[]): void {
  execFileSync("docker", ["exec", containerId(service), "rm", "-rf", ...paths], { stdio: "ignore" });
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
  4,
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

interface Row {
  scenario: string;
  payload: string;
  seconds: string;
  craneRate: string;
  wire: string;
  wireRate: string;
}

const rows: Row[] = [];

/**
 * Largest byte count in an exact 1 s window starting at or after `from`.
 * Samples are ~250 ms apart plus exec time, so interpolate between the two
 * samples that bracket t+1000 instead of using the first sample past 1 s
 * (that window is ~1.3 s and would overstate the burst).
 */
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

async function scenario(
  name: string,
  payloadBytes: number,
  request: TransferRequest,
  limitBytesPerSecond: number | null,
  samplePerSecond = false,
): Promise<void> {
  transferRateLimiter.setRate(limitBytesPerSecond);
  const before = await wireBytesAsync();
  const start = Date.now();
  let maxSecond = 0;
  let sampler: Promise<void> | null = null;
  if (samplePerSecond) {
    const samples: { t: number; bytes: number }[] = [];
    let stop = false;
    sampler = (async () => {
      while (!stop) {
        // Timestamp after the snapshot: `t` must describe the moment the
        // counters were read, or interpolation skews the 1 s windows.
        const bytes = await wireBytesAsync();
        samples.push({ t: Date.now(), bytes });
        await sleep(250);
      }
    })();
    const job = run(request);
    await job;
    stop = true;
    await sampler;
    samples.push({ t: Date.now(), bytes: await wireBytesAsync() });
    maxSecond = largestOneSecond(samples, start + 2000);
  } else {
    await run(request);
  }
  const elapsed = Date.now() - start;
  const wire = (await wireBytesAsync()) - before;
  rows.push({
    scenario: name,
    payload: fmtMb(payloadBytes),
    seconds: (elapsed / 1000).toFixed(2),
    craneRate: fmtRate(payloadBytes, elapsed),
    wire: fmtMb(wire),
    wireRate: fmtRate(wire, elapsed),
  });
  if (maxSecond > 0) console.log(`  ${name}: largest 1 s wire sample ${fmtMb(maxSecond)} MB (after the first 2 s)`);
  transferRateLimiter.setRate(null);
}

const root = await fs.mkdtemp(`${tmpdir()}/crane-t15-`);
try {
  const sftpProfile: ConnectProfile = {
    protocol: "sftp",
    host: "127.0.0.1",
    port: Number(process.env.CRANE_TEST_SERVER_PORT ?? 2222),
    username: "crane",
    auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
    concurrency: 4,
  };
  const ftpProfile: ConnectProfile = {
    protocol: "ftp",
    host: "127.0.0.1",
    port: Number(process.env.CRANE_TEST_FTP_PORT ?? 2121),
    username: "crane",
    auth: { method: "password", password: process.env.CRANE_TEST_PASSWORD ?? "crane" },
    concurrency: 4,
  };
  const sftp = await sessions.connect(sftpProfile);
  const ftp = await sessions.connect(ftpProfile);
  const sftpRef = { kind: "sftp" as const, sessionId: sftp.sessionId };
  const ftpRef = { kind: "sftp" as const, sessionId: ftp.sessionId };
  const local = { kind: "local" as const };

  const up = Buffer.alloc(8 * MB, 1);
  const down = Buffer.alloc(8 * MB, 2);
  const server = Buffer.alloc(8 * MB, 3);
  const slow = Buffer.alloc(7 * MB, 4);
  const big = Buffer.alloc(64 * MB, 5);
  const read = Buffer.alloc(16 * MB, 6);
  const many = Buffer.alloc(1 * MB, 7);
  const manyNames = Array.from({ length: 20 }, (_, i) => `many-${String(i).padStart(2, "0")}.bin`);
  const four = Buffer.alloc(2 * MB, 8);
  const fourNames = Array.from({ length: 4 }, (_, i) => `four-${String(i).padStart(2, "0")}.bin`);
  for (const [name, data] of Object.entries({
    "up.bin": up,
    "down.bin": down,
    "server.bin": server,
    "slow.bin": slow,
    "big.bin": big,
    "read.bin": read,
  })) {
    await fs.writeFile(join(root, name), data);
  }
  await fs.mkdir(join(root, "many"));
  await Promise.all(manyNames.map((name) => fs.writeFile(join(root, "many", name), many)));
  await fs.mkdir(join(root, "four"));
  await Promise.all(fourNames.map((name) => fs.writeFile(join(root, "four", name), four)));

  clearContainer(
    "sftp",
    "/home/crane/t15-up",
    "/home/crane/t15-s2s-src",
    "/home/crane/t15-slow",
    "/home/crane/t15-read",
    "/home/crane/t15-many",
    "/home/crane/t15-four",
  );
  clearContainer("ftp", "/home/crane/t15-s2s", "/home/crane/t15-s2s-dst");
  execFileSync("docker", ["compose", "cp", join(root, "down.bin"), "ftp:/home/crane/t15-down.bin"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
  execFileSync("docker", ["compose", "cp", join(root, "server.bin"), "sftp:/home/crane/t15-server.bin"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
  execFileSync("docker", ["compose", "cp", join(root, "read.bin"), "sftp:/home/crane/t15-read.bin"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
  execFileSync("docker", ["compose", "cp", join(root, "many"), "sftp:/home/crane/t15-many"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });
  execFileSync("docker", ["compose", "cp", join(root, "four"), "sftp:/home/crane/t15-four"], {
    cwd: process.cwd(),
    stdio: "ignore",
  });

  // Upload and download together: one shared 2 MB/s budget.
  transferRateLimiter.setRate(2 * MB);
  const beforeShared = await wireBytesAsync();
  const sharedStart = Date.now();
  await Promise.all([
    run({ from: local, to: sftpRef, sourceBase: root, destDir: "/home/crane/t15-up", names: ["up.bin"] }),
    run({ from: ftpRef, to: local, sourceBase: ftp.initialPath, destDir: `${root}/down`, names: ["t15-down.bin"] }),
  ]);
  const sharedMs = Date.now() - sharedStart;
  const sharedWire = (await wireBytesAsync()) - beforeShared;
  rows.push({
    scenario: "upload+download 2 MB/s",
    payload: fmtMb(16 * MB),
    seconds: (sharedMs / 1000).toFixed(2),
    craneRate: fmtRate(16 * MB, sharedMs),
    wire: fmtMb(sharedWire),
    wireRate: fmtRate(sharedWire, sharedMs),
  });
  transferRateLimiter.setRate(null);

  await scenario(
    "server-to-server 2 MB/s",
    8 * MB,
    { from: sftpRef, to: ftpRef, sourceBase: "/home/crane", destDir: "/t15-s2s", names: ["t15-server.bin"] },
    2 * MB,
  );
  await scenario(
    "0.1 MB/s 7 MB upload",
    7 * MB,
    { from: local, to: sftpRef, sourceBase: root, destDir: "/home/crane/t15-slow", names: ["slow.bin"] },
    0.1 * MB,
  );
  await scenario(
    "local-to-local 64 MB (limit on)",
    64 * MB,
    { from: local, to: local, sourceBase: root, destDir: `${root}/local`, names: ["big.bin"] },
    2 * MB,
  );
  await scenario(
    "SFTP download 2 MB/s (R1)",
    16 * MB,
    { from: sftpRef, to: local, sourceBase: "/home/crane", destDir: `${root}/read`, names: ["t15-read.bin"] },
    2 * MB,
    true,
  );
  // Default concurrency is 4 (prefs.constants.ts), matching this queue.
  await scenario(
    "SFTP 20 x 1 MB 2 MB/s",
    20 * MB,
    {
      from: sftpRef,
      to: local,
      sourceBase: "/home/crane/t15-many",
      destDir: `${root}/many-down`,
      names: manyNames,
    },
    2 * MB,
    true,
  );
  await scenario(
    "SFTP 1 MB 0.1 MB/s",
    1 * MB,
    {
      from: sftpRef,
      to: local,
      sourceBase: "/home/crane/t15-many",
      destDir: `${root}/slow-one`,
      names: [manyNames[0]],
    },
    0.1 * MB,
    true,
  );
  await scenario(
    "SFTP 4 x 1 MB 0.1 MB/s",
    4 * MB,
    {
      from: sftpRef,
      to: local,
      sourceBase: "/home/crane/t15-many",
      destDir: `${root}/slow-four`,
      names: manyNames.slice(0, 4),
    },
    0.1 * MB,
    true,
  );
  await scenario(
    "SFTP 4 x 2 MB 2 MB/s",
    8 * MB,
    {
      from: sftpRef,
      to: local,
      sourceBase: "/home/crane/t15-four",
      destDir: `${root}/four-down`,
      names: fourNames,
    },
    2 * MB,
    true,
  );

  console.log("\nscenario                         payload MB  seconds  crane MB/s  wire MB  wire MB/s");
  for (const row of rows) {
    console.log(
      `${row.scenario.padEnd(32)} ${row.payload.padStart(10)} ${row.seconds.padStart(8)} ${row.craneRate.padStart(11)} ${row.wire.padStart(8)} ${row.wireRate.padStart(10)}`,
    );
  }
} finally {
  transferRateLimiter.setRate(null);
  sessions.disconnectAll();
  await fs.rm(root, { recursive: true, force: true });
}
