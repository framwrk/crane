export {};

const start = performance.now();
const suites: Array<{ name: string; cmd: string[] }> = [
  { name: "offline", cmd: ["bun", "run", "test-server/run-offline.ts"] },
  { name: "ui", cmd: ["bun", "run", "test-server/ui/run.ts", "all"] },
];

const results = await Promise.all(
  suites.map(async (suite) => {
    const t0 = performance.now();
    const proc = Bun.spawn(suite.cmd, {
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { ...suite, stdout, stderr, exitCode, elapsed: (performance.now() - t0) / 1000 };
  }),
);

let failed = false;
for (const r of results) {
  process.stdout.write(`\n=== ${r.name} (${r.elapsed.toFixed(2)}s, exit=${r.exitCode}) ===\n`);
  process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.exitCode !== 0) failed = true;
}

const total = ((performance.now() - start) / 1000).toFixed(2);
console.log(`\nALL CRANE TESTS: ${failed ? "FAIL" : "PASS"} in ${total}s`);
if (failed) process.exit(1);
