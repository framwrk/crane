// Relays an agent's stdio to the socket Crane listens on while Agent access is
// on. It never starts Crane: with Crane closed, the agent gets an error.
"use strict";
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const isWindows = process.platform === "win32";

function appDataFolder() {
  if (isWindows) return process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  // XDG_CONFIG_HOME isn't read: an agent may not have it. When it moves Crane's data, Crane sets CRANE_AGENT_SOCKET.
  if (process.platform === "linux") return path.join(os.homedir(), ".config");
  return path.join(os.homedir(), "Library", "Application Support");
}

const socketPath = process.env.CRANE_AGENT_SOCKET || path.join(appDataFolder(), "Crane", "agent", "crane.sock");

const NOT_RUNNING = "Crane isn't running, or Agent access is off. Open Crane and turn on Settings → Agent access.";

/** On Windows the file at the socket path holds the name of the pipe Crane listens on. */
function address() {
  if (!isWindows) return socketPath;
  let pipe;
  try {
    pipe = fs.readFileSync(socketPath, "utf8").trim();
  } catch (err) {
    fail(err.code === "ENOENT" ? NOT_RUNNING : `Couldn't reach Crane: ${err.message}`);
  }
  if (!pipe.startsWith("\\\\.\\pipe\\crane-agent-")) fail(`Couldn't reach Crane: ${socketPath} doesn't name its pipe.`);
  return pipe;
}

function fail(reason) {
  process.stderr.write(`${reason}\n`);
  process.exit(1);
}

const socket = net.connect(address());
let connected = false;

socket.on("connect", () => {
  connected = true;
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});

socket.on("error", (err) => {
  if (!connected) {
    fail(err.code === "ENOENT" || err.code === "ECONNREFUSED" ? NOT_RUNNING : `Couldn't reach Crane: ${err.message}`);
  }
  process.exit(0);
});

socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
