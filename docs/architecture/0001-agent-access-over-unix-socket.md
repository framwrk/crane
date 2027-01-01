# Agent access runs inside Crane and is reached over a Unix socket

Agent access is an MCP server that runs inside Crane's main process, so it exists only while Crane is open. It works on the same sessions, transfer queue, favorites and bookmarks as the UI. Agents reach it through `crane-mcp`, a stdio shim bundled in the app. The shim holds no state: it relays MCP messages to a Unix socket in Crane's userData folder, created with mode 0600, and exits with a clear error if Crane is not running. We chose this because every MCP client we target (Claude Code, T3 Code, Claude Desktop) can launch a stdio server. The socket's file permissions also mean only the signed-in macOS user can reach it, with no network port and no token to issue or leak.

## Consequences

The shim is a shell script that runs Crane's own binary with `ELECTRON_RUN_AS_NODE=1`, so it needs no Node install and never starts a second copy of the app. On macOS Crane has no single-instance lock. The script depends on Electron's `RunAsNode` fuse staying on. Turning that fuse off for hardening would break Agent access unless the shim is replaced, for example by a standalone compiled binary.

On Windows there is no shell script: agents run Crane's binary with the same variable and the relay's path. There are no socket files either, so Crane listens on a named pipe. Every user can see pipe names and claim a free one, so the name is random each time, and a file at the socket's path in the user's profile says which pipe is Crane's. Windows does take a single-instance lock, because opening an app there starts a second copy; running the binary as Node never reaches it.

Linux uses the socket and the script as macOS does. An AppImage is the exception: its files have a new path each time it opens, and passing a script to the AppImage itself fails where the system blocks its sandbox, because it then adds an option that Node refuses. So Crane writes a script with a fixed path that leads to the copy that is open. Linux takes the single-instance lock too.

## Considered Options

- **Streamable HTTP on 127.0.0.1 with a bearer token.** We rejected it for v1. Any local process can probe a loopback port, so a token has to be issued, stored and rotated, and Claude Desktop's local configuration expects stdio servers. It can be added later beside the socket if a client needs HTTP.
- **A standalone MCP server process that drives Crane over its own protocol.** We rejected it because it would duplicate session and transfer state that already lives in the main process, and because the user wants agent access to exist only while Crane is open.
