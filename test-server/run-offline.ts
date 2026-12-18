import { availableParallelism } from "node:os";
import { join } from "node:path";
import { readdir } from "node:fs/promises";

// Approximate weights (seconds) for the slowest files so greedy bin-packing
// spreads them across separate workers instead of serializing them in one.
const weights: Record<string, number> = {
  "pane-navigation.test.ts": 18,
  "transfer.test.ts": 11,
  "pipelined-read-stream.test.ts": 9,
  "edit-sessions.test.ts": 7,
  "local-watch.test.ts": 5,
  "local-pane-store.test.ts": 4,
  "add-to-favorites-store.test.ts": 3,
  "transfer-pacing.test.ts": 1.5,
  "transfer-recovery.test.ts": 4,
};

// Unit tests may also sit beside the module they cover under src/.
const dirs = ["test-server", "src"];
const entries = (await Promise.all(dirs.map((dir) => readdir(dir, { recursive: true, withFileTypes: true })))).flat();
const files = entries
  .filter((e) => e.isFile() && (e.name.endsWith(".test.ts") || e.name.endsWith(".test.tsx")))
  .map((e) => {
    const parent = e.parentPath;
    return { name: e.name, path: join(parent, e.name), weight: weights[e.name] ?? 0.1 };
  })
  .sort((a, b) => b.weight - a.weight || a.path.localeCompare(b.path));

const workerCount = Math.max(1, Math.min(4, availableParallelism(), files.length));
const buckets: Array<{ files: string[]; load: number }> = Array.from({ length: workerCount }, () => ({
  files: [],
  load: 0,
}));

for (const file of files) {
  let lightest = buckets[0];
  for (const b of buckets) {
    if (b.load < lightest.load) lightest = b;
  }
  lightest.files.push(file.path);
  lightest.load += file.weight;
}

const extraArgs = process.argv.slice(2);
const start = performance.now();

const results = await Promise.all(
  buckets
    .filter((b) => b.files.length > 0)
    .map(async (bucket) => {
      const proc = Bun.spawn(["bun", "test", ...extraArgs, ...bucket.files], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr, count: bucket.files.length };
    }),
);

let pass = 0;
let skip = 0;
let fail = 0;
let failed = false;

for (const r of results) {
  const combined = `${r.stdout}\n${r.stderr}`;
  pass += Number(combined.match(/(\d+)\s+pass/)?.[1] ?? 0);
  skip += Number(combined.match(/(\d+)\s+skip/)?.[1] ?? 0);
  fail += Number(combined.match(/(\d+)\s+fail/)?.[1] ?? 0);
  if (r.exitCode !== 0) {
    failed = true;
    process.stderr.write(r.stdout);
    process.stderr.write(r.stderr);
  }
}

const elapsed = ((performance.now() - start) / 1000).toFixed(2);
console.log(
  `offline: ${pass} pass, ${skip} skip, ${fail} fail across ${files.length} files (${workerCount} workers, ${elapsed}s)`,
);
if (failed) process.exit(1);
