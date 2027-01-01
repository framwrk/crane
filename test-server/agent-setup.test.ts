import { agentSetupFor, appImageRelay } from "../src/main/services/agent/agent-setup";
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const mac = { command: "/Applications/Crane.app/Contents/Resources/crane-mcp", args: [], env: {}, socketPath: "/s" };
const windows = {
  command: "C:\\Users\\Ana Lima\\AppData\\Local\\Programs\\crane\\Crane.exe",
  args: ["C:\\crane\\resources\\crane-mcp.cjs"],
  env: { ELECTRON_RUN_AS_NODE: "1" },
  socketPath: "C:\\s",
};

test("macOS runs the bundled script, with shell quoting", () => {
  expect(agentSetupFor(mac, false).claudeCode).toBe(`claude mcp add --scope user crane -- ${mac.command}`);
  expect(agentSetupFor({ ...mac, command: "/My Apps/it's" }, false).claudeCode).toEndWith("-- '/My Apps/it'\\''s'");
});

test("Windows runs Crane as Node, in a line that works in cmd and PowerShell", () => {
  const setup = agentSetupFor(windows, true);
  expect(setup.claudeCode).toBe(
    `claude mcp add --scope user crane -e ELECTRON_RUN_AS_NODE=1 "--" "${windows.command}" ${windows.args[0]}`,
  );
  expect(JSON.parse(setup.claudeDesktop)).toEqual({
    mcpServers: { crane: { command: windows.command, args: windows.args, env: windows.env } },
  });
});

test.skipIf(process.platform !== "linux")("an AppImage's agent command runs only while that Crane is open", () => {
  const dir = mkdtempSync(join(tmpdir(), "crane-relay-"));
  const relay = join(dir, "it's crane-mcp");
  const command = join(dir, "crane-mcp");
  const run = (crane: string, pid?: number): { code: number; out: string; err: string } => {
    writeFileSync(command, appImageRelay(relay, crane, pid), { mode: 0o700 });
    const result = Bun.spawnSync([command, "a b"]);
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  };
  try {
    writeFileSync(relay, '#!/bin/sh\necho "relay got $1"\n', { mode: 0o700 });
    const running = realpathSync(process.execPath);
    expect(run(running)).toEqual({ code: 0, out: "relay got a b\n", err: "" });
    // Another program took the process id, or nothing has it.
    expect(run("/tmp/.mount_Crane-old/crane")).toMatchObject({ code: 1, out: "" });
    const gone = run(running, 2 ** 22 + 1);
    expect(gone).toMatchObject({ code: 1, out: "" });
    expect(gone.err).toStartWith("Crane isn't running, or Agent access is off.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
