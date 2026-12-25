# Crane

Crane is a macOS file manager for remote servers. This glossary fixes the words used for its connections, its workspace, and the agents that act through it.

## Connections

**Favorite**:
A saved connection to one server endpoint. Its secret, if it has one, is kept apart from the favorite and never shown.
_Avoid_: Site, profile, saved server

**Bookmark**:
A saved folder, either on this Mac or reached through a **Favorite**.
_Avoid_: Shortcut, pinned folder

**Session**:
One live connection to a server, opened from a **Favorite** or from details typed in.
_Avoid_: Connection (when meaning the live link), tab

## Workspace

**Pane**:
One of the two side-by-side file views in the window. Each shows this Mac or a **Session**.
_Avoid_: Panel, side, column

**Transfer queue**:
The single list of copy jobs between this Mac and servers, or between two servers, shared by the user and every **Agent**.
_Avoid_: Downloads, job list

**Staging file**:
The hidden `.crane-part` file a copy is written to, in the same folder as its destination, before it is renamed into place.
_Avoid_: Temporary file, temp file

## Agents

**Agent access**:
The setting that lets **Agents** use Crane while it is open. It is off until the user turns it on.
_Avoid_: MCP server, agent mode, AI integration

**Agent**:
A program, such as Claude Code, T3 Code, or Claude Desktop, that is connected to Crane through **Agent access**.
_Avoid_: AI, assistant, bot, client

**Agent session**:
A **Session** opened by an **Agent**. It is never shown in a **Pane**, but its transfers appear in the **Transfer queue**.
_Avoid_: Background session, headless session

**Handover**:
When an **Agent** disconnects, its unfinished transfers, and the **Agent sessions** they run on, pass to the user. From then on they behave as if the user had started them.
_Avoid_: Adoption, orphaned transfer

**Access level**:
How much **Agent access** allows: Read-only (the default), Ask for changes, or Full access.
_Avoid_: Permission mode, trust level
