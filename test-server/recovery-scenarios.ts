/**
 * Run the live restart-recovery scenarios in test-server/transfer-recovery.test.ts
 * against the Docker test servers for the given protocols. Each scenario
 * spawns its own child processes, so this runs `bun test` rather than
 * importing the scenarios here.
 */
export async function runRecoveryScenarios(protocols: string[]): Promise<void> {
  const proc = Bun.spawn(["bun", "test", "test-server/transfer-recovery.test.ts", "-t", "live servers"], {
    cwd: `${import.meta.dir}/..`,
    env: { ...process.env, CRANE_TEST_SERVERS: "1", CRANE_RECOVERY_PROTOCOLS: protocols.join(",") },
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`Restart recovery scenarios failed for ${protocols.join(", ")} (exit ${code})`);
}
