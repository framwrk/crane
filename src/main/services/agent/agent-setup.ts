import type { AgentSetup } from "@shared/agent/agent.types";
import { isWindows } from "@shared/platform/platform.utils";

interface AgentCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
  socketPath: string;
}

function quote(value: string, windows: boolean): string {
  if ((windows ? /^[\w@+=:,./\\-]+$/ : /^[\w@%+=:,./-]+$/).test(value)) return value;
  // Windows paths cannot contain a double quote, and both cmd and PowerShell read these.
  return windows ? `"${value}"` : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The command agents run for a Crane that is an AppImage. Its files are mounted
 * at a new place each time Crane opens, so this script stays in Crane's data
 * folder and is rewritten to lead to the copy that is running. It checks that
 * Crane is still there first: once it closes, anyone could put a file at that
 * place.
 */
export function appImageRelay(relay: string, crane = process.execPath, pid = process.pid): string {
  return `#!/bin/sh
# Written by Crane. Connects an agent to the copy of Crane that is open.
if [ "$(readlink /proc/${pid}/exe)" = ${quote(crane, false)} ]; then
  exec ${quote(relay, false)} "$@"
fi
echo "Crane isn't running, or Agent access is off. Open Crane and turn on Settings → Agent access." >&2
exit 1
`;
}

/** What to paste into an agent so it can reach Crane. */
export function agentSetupFor({ command, args, env, socketPath }: AgentCommand, windows = isWindows): AgentSetup {
  const hasEnv = Object.keys(env).length > 0;
  const claudeCode = [
    "claude mcp add --scope user crane",
    // After the name: -e takes every word that follows it.
    ...Object.entries(env).map(([key, value]) => `-e ${quote(`${key}=${value}`, windows)}`),
    // PowerShell drops a bare -- when it starts a script.
    windows ? '"--"' : "--",
    quote(command, windows),
    ...args.map((arg) => quote(arg, windows)),
  ].join(" ");
  const claudeDesktop = JSON.stringify({ mcpServers: { crane: { command, args, ...(hasEnv ? { env } : {}) } } }, null, 2);
  return { command, args, ...(hasEnv ? { env } : {}), socketPath, claudeCode, claudeDesktop };
}
