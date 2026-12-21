// Relays an agent's stdio to the socket Crane listens on while Agent access is
// on. It never starts Crane: with Crane closed, the agent gets an error.
"use strict";
const net = require("net");
const os = require("os");
const path = require("path");

const socketPath =
  process.env.CRANE_AGENT_SOCKET || path.join(os.homedir(), "Library", "Application Support", "Crane", "agent", "crane.sock");

const socket = net.connect(socketPath);
let connected = false;

socket.on("connect", () => {
  connected = true;
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
});

socket.on("error", (err) => {
  if (!connected) {
    const reason =
      err.code === "ENOENT" || err.code === "ECONNREFUSED"
        ? "Crane isn't running, or Agent access is off. Open Crane and turn on Settings → Agent access."
        : `Couldn't reach Crane: ${err.message}`;
    process.stderr.write(`${reason}\n`);
    process.exit(1);
  }
  process.exit(0);
});

socket.on("close", () => process.exit(0));
process.stdin.on("end", () => socket.end());
