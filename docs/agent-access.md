# Agent access

Agent access lets agents such as Claude Code, T3 Code, and Claude Desktop use Crane while it is
open. An agent can browse and read files on your favorites, transfer files, and manage favorites
and bookmarks. Turn it on in **Settings → Agent Access**. It is off by default.

The terms used here (agent, agent session, handover, access level) are defined in
[GLOSSARY.md](../GLOSSARY.md). Why it works this way is recorded in
[ADR 0001](architecture/0001-agent-access-over-unix-socket.md).

## How agents connect

Crane runs an MCP server in its main process, and only while Crane is open and Agent access is on.
It listens on a Unix socket at `~/Library/Application Support/Crane/agent/crane.sock`. The folder
is mode `0700` and the socket is mode `0600`, so only your own user account can reach it. Crane opens
no network port. On Linux the socket is at `~/.config/Crane/agent/crane.sock`, with the same modes.

Windows has no socket files, so there Crane listens on a named pipe with a new random name each
time. It writes that name to `%APPDATA%\Crane\agent\crane.sock`, inside your user profile, and the
relay reads it from there.

Agents start `Crane.app/Contents/Resources/crane-mcp` as a stdio MCP server. That script runs
Crane's own binary as Node (`ELECTRON_RUN_AS_NODE=1`) with `crane-mcp.cjs`. The relay pipes stdio to
the socket and does nothing else. It never launches Crane. If Crane is closed or Agent access is
off, it prints:

> Crane isn't running, or Agent access is off. Open Crane and turn on Settings → Agent access.

and exits with status 1.

On Windows, agents start `Crane.exe` itself with `ELECTRON_RUN_AS_NODE=1` and the path of
`resources\crane-mcp.cjs`, because they can't start a script directly.

On Linux, a Crane installed from a `.deb` has the same `crane-mcp` script, in
`/opt/Crane/resources`. An AppImage has no fixed place for it: its files are mounted in a new folder
each time Crane opens. So each time Agent access starts, Crane writes a small script to
`~/.config/Crane/agent/crane-mcp` that leads to the copy that is open, and agents start that one. The
script first checks that the process it was written for is still Crane, because after Crane closes
another program could put a file at the same place.

**Settings → Agent Access** shows setup lines to copy: a `claude mcp add` command for Claude Code,
JSON for Claude Desktop's `claude_desktop_config.json`, and a plain command for T3 Code and other
apps. Crane never edits other apps' configuration. On Windows the Claude Code line is written for
PowerShell, which drops a bare `--`, so keep the quotes around it.

In development (`bun run dev`) the setup lines run the dev Electron binary against
`resources/agent/crane-mcp.cjs`. When the socket isn't at the default path, they add
`CRANE_AGENT_SOCKET` so the relay finds it.

Turning Agent access off disconnects every agent (with handover, below) and closes the socket. Only
one copy of Crane can serve agents at a time. A second copy reports "Another copy of Crane is
already serving agents." in Settings.

## Access levels

| Level                       | What agents may do                               |
| --------------------------- | ------------------------------------------------ |
| **Read-only** (the default) | Read only. No downloads, uploads, or edits.      |
| **Ask for changes**         | Reads freely. Crane asks you before each change. |
| **Full access**             | Reads and changes, without asking.               |

A change of level applies to the agent's next request.

**Reads** are allowed at every level: listing folders, file info, reading text files, folder sizes,
comparing folders, reporting the panes, listing favorites, bookmarks, and transfers, and connecting
to or disconnecting from favorites.

**Changes** need Ask for changes or Full access: downloads, uploads, server-to-server copies, new
folders, renames, deletes (folders with their contents), writing a file, adding, editing, deleting,
or reordering favorites and bookmarks, and pausing, resuming, or cancelling any transfer.

With **Ask for changes**, Crane comes to the front and asks. The choices are **Deny**, **Allow
Once**, and **Allow Until Disconnect** (every change from that agent until it disconnects). A
request that isn't answered within 2 minutes is denied. A delete names the items and says
"including everything inside" for folders.

## Tools

Results are JSON text. Errors are returned as tool errors with a message.

| Tool                                                                                           | Kind   | Notes                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `list_connections`                                                                             | Read   | Favorites visible to agents. Never includes secrets.                                                                                             |
| `connect`, `disconnect`, `list_sessions`                                                       | Read   | Agents connect only through favorites, and each agent has its own sessions.                                                                      |
| `list_dir`, `stat`, `folder_size`                                                              | Read   | `list_dir` returns 1000 entries a page, with a cursor.                                                                                           |
| `read_file`                                                                                    | Read   | UTF-8 text, up to 512 KB per call, or a byte range. Binary files return an error that suggests `download`.                                       |
| `compare_folders`                                                                              | Read   | Waits up to 300 seconds and returns the differences.                                                                                             |
| `get_panes`                                                                                    | Read   | What each pane shows: this computer with its path, or a favorite's id, name, and path. Unsaved connections and hidden favorites give no details. |
| `list_bookmarks`, `list_transfers`, `transfer_status`                                          | Read   | `transfer_status` can wait up to 300 seconds. Every agent can see every job.                                                                     |
| `download`, `upload`, `copy_remote`                                                            | Change | Returns a job id at once. Conflicts follow the agent's policy: `skip` (the default), `keepBoth`, or `replace`.                                   |
| `pause_transfer`, `resume_transfer`, `cancel_transfer`                                         | Change |                                                                                                                                                  |
| `mkdir`, `rename`, `delete`                                                                    | Change | `delete` removes folders with everything inside.                                                                                                 |
| `write_file`                                                                                   | Change | UTF-8, up to 512 KB. Fails if the file exists unless `replace` is set.                                                                           |
| `save_favorite`, `delete_favorite`, `reorder_favorites`                                        | Change | Agents never read or set secrets or the hidden flag. Changing a favorite's server, port, user, or sign-in method clears its saved secret.        |
| `add_bookmark`, `rename_bookmark`, `remove_bookmark`, `reorder_bookmarks`, `reassign_bookmark` | Change |                                                                                                                                                  |

## Favorites hidden from agents

Each favorite has a **Hidden from agents** checkbox in its edit form. Only you can change it. A
hidden favorite, and every bookmark on it, is invisible to agents: it is missing from lists, and
connecting to it fails as if it didn't exist. Agent sessions already open on a favorite stop
working once you hide it.

When a favorite has no saved password or key passphrase, Crane asks you for it in the app. The
secret is used once and isn't saved.

## Agent sessions

Agent sessions never appear in a pane. An agent session closes when its agent disconnects, or after
10 minutes without use, unless an unfinished transfer is still using it.

The **agent indicator** in the toolbar appears while Agent access is on. Its popover lists the
connected agents and their sessions, each with a **Disconnect** button, and the sessions handed
over to you.

## Transfers and handover

Agent transfers join the same transfer queue as yours, labelled **Started by** and the agent's name.

When an agent disconnects, or you press **Disconnect**, its unfinished transfers and the sessions
they run on are handed over to you. They carry on as if you had started them, appear in the agent
indicator as **Handed over**, and each session closes after its last transfer finishes. Only
transfers survive a disconnect. Pending reads and prompts are cancelled.

## Privacy and logging

Agent actions are written to Crane's log under the `agent` scope. File contents are never logged.
Jobs on sessions an agent can't see (yours on unsaved connections or hidden favorites) are listed
without their paths or names.

## Not in this version

- Running commands over SSH
- Browsing files on this computer
- Opening files in an external editor
- Connecting over HTTP
