import { expect, test } from "bun:test";
import { agentSetupFor } from "../src/main/services/agent/agent-setup";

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
