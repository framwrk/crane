# Crane features

What Crane can do, and how to do it.

To copy a file, launch the app, press **⌘K** to connect to a server, click a file, and press **F5**
to send it to the other pane. The rest of this document covers the details.

Shortcuts here are the macOS ones. On Windows and Linux, use Ctrl instead of ⌘; Settings → Keybindings
lists the keys that differ.

- [The window](#the-window)
- [Browsing](#browsing)
- [Selecting files](#selecting-files)
- [Local file management](#local-file-management)
- [Connecting to a server](#connecting-to-a-server)
- [Terminal](#terminal)
- [S3 connections](#s3-connections)
- [SMB connections](#smb-connections)
- [SCP connections](#scp-connections)
- [WebDAV connections](#webdav-connections)
- [Host key verification](#host-key-verification)
- [Favorites](#favorites)
- [Bookmarks](#bookmarks)
- [Remote file management](#remote-file-management)
- [Transferring files](#transferring-files)
- [Comparing folders](#comparing-folders)
- [Conflicts](#conflicts)
- [The inspector](#the-inspector)
- [Editing remote files](#editing-remote-files)
- [Agent access](#agent-access)
- [Settings](#settings)
- [Updates](#updates)
- [Logs and privacy](#logs-and-privacy)
- [Keyboard reference](#keyboard-reference)
- [Known limitations](#known-limitations)

---

## The window

Crane is a dual-pane file manager. Each pane shows the local disk or a server, in any
combination: local and local, local and server, or two servers. The left pane starts on your Mac
and the right pane starts empty; it appears when you connect a server or open a second Local pane
with **⇧⌘K**, the **Open New Local Pane** toolbar button, or **File → Open New Local Pane**.

| Region             | What it is                                                                                                                                                                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Toolbar**        | Back/Forward capsule, the active pane's title and location, then Open New Local Pane (shown while fewer than two Local panes are open), Refresh, New Folder, Move to Trash (or Delete on remote panes), and Get Info. Acts on the **active pane**.                            |
| **Sidebar**        | A floating inset card with `Connect to Server`, Devices (mounted volumes; right-click one for Open in New Pane or Eject), Folders (Home, Desktop, Documents, Downloads, Movies, Music, Pictures), Favorites, Bookmarks, and a footer with Settings (left) and Update (right). |
| **Panes**          | Either pane can show the local disk or a server, each with a two-row header (title and path) and a status line. The path row is mirrored on local and remote panes.                                                                                                           |
| **Transfer panel** | Floating transfer queue in the notification corner, over the panes. Opens when you start a transfer; collapse it to a summary card and keep browsing.                                                                                                                         |
| **Inspector**      | Right-hand info panel. Toggle with **⌘I**.                                                                                                                                                                                                                                    |

**The active pane** is marked by a faint accent-tinted hairline under its header and full-strength
labels; the other pane's labels are muted. Every toolbar button and keyboard shortcut applies to
it. Click a pane or press **⇥** to switch. Keyboard focus and the active pane are the same thing.
The title dims when the window is inactive.

The window follows your system light or dark appearance by default, and you can pin it to light or
dark in [Settings](#settings). **Liquid Glass** (Settings → Appearance → Window) lets the desktop
show through the sidebar and toolbar; the panes, dialogs and transfer panel stay solid. The
default setting reproduces the standard look.

---

## Browsing

**Navigate into a folder:** double-click it, or select it and press **⌘↓**.
**Go to the parent folder:** **⌘↑**. You land in the parent folder with the folder you left
selected, as in Finder. **Back** and **Forward:** the toolbar arrows. Each pane keeps its own
independent history.

**Breadcrumbs.** The path row under each pane's title shows your path. It is mirrored on local and
remote panes and stays visible in the terminal view. Click any segment to jump there.
**Double-click the path row** to turn it into an editable text field: type a path and press Return.
Escape cancels. On a deep path, middle folders collapse into a **…** button labelled **Show N hidden
folders**; the first, parent, and current folder stay visible, and clicking **…** lists the hidden
folders.

**Path row icons.** With **Show folder icons in path** turned on in
[Settings → Appearance](#appearance), the row uses folder glyphs and › separators instead of
slashes. It is off by default.

**Go to Folder (⇧⌘G).** Opens a dialog for typing a path directly, in either pane.

**Sorting.** Click the **Name**, **Size**, or **Date Modified** column header. Click again to
reverse the order. Folders sort before files by default, and names use natural order, so
`file2` comes before `file10`. Each pane sorts independently. With **Folders first** enabled, folders sort
by name among themselves in the Size column, even while Crane calculates folder sizes.

In narrow panes, Date Modified and then Size are hidden so filenames remain readable alongside the
inspector. Widen the pane or close the inspector to show those columns again.

**Hidden files** are off by default. Toggle with **⇧⌘.** (Command-Shift-period). Crane remembers
the setting across launches, and it is the same setting as the one in [Settings](#settings).

**Status line.** Each pane's footer shows item count and free space (`19 items, 42.39 GB
available`). With a selection, it switches to `3 of 19 selected`.

**Live refresh.** A local folder updates itself when another app creates, renames, or deletes
something in it. A remote folder fills in as each transferred item finishes, and refreshes when you
switch back to Crane if it was listed more than five seconds earlier. These automatic refreshes
never show **Loading…**, never block file operations, and keep your selection, focus, and scroll
position. **⌘R** still refreshes on demand, which is the way to see other people's remote changes
immediately. Network volumes (SMB or AFP mounts in Finder) may not report local changes: use **⌘R**
there. Transfer staging files are never listed, even with hidden files shown.

**Large directories** are virtualized: Crane renders only the visible rows, so a 10,000-file
directory opens and scrolls without stalling.

**Symlinks** appear with an arrow badge. The inspector shows the target kind when known.
Transfers skip symlinks; recursive deletes do not follow them.

### Folder sizes

Folders show `--` in the Size column. Turn on **Calculate folder sizes** in
[Settings](#settings), and Crane walks each folder and shows the total instead, in both the file
list and the inspector.

The setting is off by default, and off for remote panes even when it is on, because the cost
differs by location:

- **Locally:** Crane sizes only the rows on screen, and only after scrolling pauses, so scrolling
  through a large directory does not start calculations for rows you scroll past. At most four
  walks run at a time.
- **Remotely:** sizing a tree is the most expensive operation Crane runs on a server, so it needs
  a second switch: **Include remote folders**. SFTP sizing walks the tree with one round trip per
  directory. S3 sizing lists the prefix and sums object sizes without a delimiter. SMB sizing walks
  the share one directory listing at a time, WebDAV sizing does the same with one `PROPFIND`
  per folder, and SCP sizing with one shell listing per folder. Only one remote
  sizing job runs per session at a time to limit competition with transfers. Results are cached.

Totals are _apparent size_ (the sum of the file sizes inside, excluding directory metadata), not
disk usage. Symlinks count at their own size, and Crane does not follow them, so a link to `/`
cannot turn one folder into a walk of the whole filesystem. Unreadable subfolders contribute
nothing instead of failing the total.

Totals are cached. Press **⌘R** on a directory to drop the cached totals for it and everything
below it: that is the moment you tell Crane the contents changed. Disconnecting from a server
discards its totals.

---

## Selecting files

| Action          | How                                    |
| --------------- | -------------------------------------- |
| Select one      | Click, **↑** up, or **↓** down         |
| Extend a range  | **⇧**-click, **⇧↑** up, or **⇧↓** down |
| Add/remove one  | **⌘**-click                            |
| Select all      | **⌘A**                                 |
| Clear selection | **Escape**, or click empty space       |

Selection survives a refresh of the same directory: if you re-list a folder, whatever still exists
stays selected. This includes automatic refreshes, which also keep the focused row and scroll
position.

---

## Local file management

**New folder (⇧⌘N).** Creates `untitled folder` and starts inline rename so you can type the real
name. Subsequent folders continue the numbering.

**Rename (Return).** Select exactly one item and press Return. This is the Finder convention;
ForkLift opens with Return instead. Use **⌘↓** to open. Return commits the rename, and Escape
cancels it.

**Move to Trash (⌘⌫).** Moves the item to the macOS Trash, so you can recover it in Finder. Remote
deletes are permanent, and Crane asks for confirmation first.

**Copy and paste (⌘C, ⌘V).** Copy in one pane and paste in the other. It works in every direction,
including local to remote and remote to local: pasting routes through the transfer queue.

**Copy to the other pane (F5).** **Move between local panes (F6).**

**Undo (⌘Z).** Undoes local renames and moves, up to 50 levels deep. Transfers and deletes are not
undoable; recover Trash items through Finder instead.

The right-click menu on a file includes **Open** and **Reveal in Finder**. Open uses the file's
default app.

**Right-click a file** (local): Open · Reveal in Finder · Rename · Copy · Transfer to Remote / Other Pane · Move to Trash.
**Right-click empty space**: New Folder · Paste · Refresh.

---

## Connecting to a server

**Quick Connect** is a dialog. It opens at launch, after you disconnect a server, or when you
press **⌘K** or click **Connect to Server** at the top of the sidebar. Saved favorites are listed
in the sidebar rather than the dialog. **Cancel** returns you to whatever the pane showed before.

A connection that is taking too long can be stopped while it opens: click **Cancel** in the
connecting placeholder or the connection dialog, or click the favorite's row in the sidebar again.
The pane keeps whatever it showed before.

**Remote to remote:** with the right pane connected, select the left pane and press **⌘K** (or
click **Connect to Server**) to connect a server there. A new connection replaces the selected
pane when the right pane is already connected, and otherwise opens in the right pane. Connecting
over a Local pane needs no confirm because no server is lost.

**Two Local panes:** press **⇧⌘K**, use the toolbar button, or choose **File → Open New Local Pane**
to open Home in the other slot. **Open in New Pane** on a sidebar folder opens that folder the same
way. With one Local pane and one server, the new pane asks **Disconnect from &lt;server&gt;?**
first; Cancel leaves the server connected. With two servers it replaces the active pane. Clicking
a sidebar location opens it in the active Local pane, in the other pane when that one is local, or
asks before replacing a server.

| Field                               | Notes                                                                                                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Protocol**                        | SFTP or SCP (with an SSH terminal), FTP, explicit FTPS, implicit FTPS, S3, SMB, WebDAV, or WebDAVS. SFTP is selected by default.                                                          |
| **Server**                          | Hostname or IP.                                                                                                                                                                           |
| **Port**                            | Defaults to 22 for SFTP and SCP, 21 for FTP and FTPS, 990 for implicit FTPS, 445 for SMB, and 80 or 443 for WebDAV or WebDAVS.                                                            |
| **Username**                        |                                                                                                                                                                                           |
| **Authenticate**                    | Equal-width **Password**, **Private Key**, and **SSH Agent** buttons (the last two for SFTP and SCP).                                                                                     |
| **Password** / **Key + Passphrase** | Key auth takes a path to your private key; the passphrase field appears with it. Agent auth uses keys already loaded in your agent.                                                       |
| **Remote Path**                     | Where to start browsing. Blank means your home directory, the SMB share root, or the WebDAV server path.                                                                                  |
| **Local Path**                      | Optional. Opens this folder in the left pane when connecting the right pane, if the left pane is still local.                                                                             |
| **Favorite name**                   | Shown while **Save as Favorite** is on; names the saved entry.                                                                                                                            |
| **Note**                            | Free text, shown when editing the favorite.                                                                                                                                               |
| **Label**                           | A color dot for spotting a favorite in a long list: seven presets plus **Custom**, which opens a Color picker with a color area, hue slider, hex code and, when available, an eyedropper. |

Crane keeps a custom port when you switch protocols. In **Local Path**, `~` expands to your home folder (for example `~/Downloads`).

**Options** reveals connection-specific controls:

- **Keepalive (s)**: SFTP and SCP only; how often to ping an idle connection. The default is 15.
- **Concurrency**: parallel transfer channels, 1-7. Seeded from **Default concurrency** in
  [Settings](#settings), which starts at 4. Raise it for many small files; lower it if your server
  limits sessions. Typed values outside the range are ignored and the field reverts when you leave
  it; the stepper stays within 1-7.
- **Compression**: SFTP and SCP only; negotiates zlib. Useful on slow links, at the cost of CPU.
- **Verify TLS certificate**: explicit and implicit FTPS only, and enabled by default. Disable it only for a trusted
  private or test server that uses a self-signed certificate.

Click **Connect** to connect. Turn on **Save as Favorite** at the bottom of the form to save the
settings once the connection succeeds. The **Favorite name** and **Label** fields appear only while
the switch is on; with it off, nothing is saved and those fields stay hidden.

A connected remote pane that is not saved yet shows a ★ **Add to Favorites** button in its header,
next to **More**. One click saves the connection with the default name, its
settings and its secret, and the new Favorite joins the top of the sidebar list. The button is
hidden while a Favorite already matches the connection: protocol, host, port and username, plus
bucket, endpoint and region for S3, share and domain for SMB, and root for WebDAV.

**SSH agent authentication** (SFTP and SCP only) signs with a key held by your SSH agent over `SSH_AUTH_SOCK`,
including 1Password's SSH agent. Crane never reads or stores the key. The agent must be running with
at least one usable key loaded; if `SSH_AUTH_SOCK` is unset, the socket is unreachable, or the agent
has no usable keys, the connection form says what to fix.

**If the connection drops** (Wi-Fi dies, the laptop sleeps, the server restarts), Crane grays out
the pane and, by default, retries after 1, 2, 4, 8, and 15 seconds. Transfers pause during recovery
and resume when the connection returns. If all five attempts fail, use **Reconnect** in the pane.

Transfers also retry a refused replacement connection during a short server restart, within the
configured transfer retry limit.

Disconnect with **Disconnect** in the remote pane's **More** menu, or **⌘W** / **File → Disconnect from Server**.
⌘W disconnects the active server; when the active pane is local and the other pane is connected, it
disconnects that server. With no server connected and no other command holding ⌘W, ⌘W closes the
window. If **Disconnect from Server** is rebound away from ⌘W, **⌘W** becomes Close Window; a rebound
Disconnect key never closes the window when nothing is connected.

Closing the window with ⌘W, **Window → Close Window**, or the red button asks first when transfers run,
a server is connected or an edited file has not finished uploading. Closing never uploads an editor
save: it aborts the upload, keeps the edited file, cancels unfinished transfers, removes their
partial files and disconnects. **⌘Q** asks **Quit Crane?** for the same work; Quit keeps the same
edited files, saves recoverable transfers for the next launch (see
[Transfers after a quit or crash](#transfers-after-a-quit-or-crash)), cancels the rest, removes
partial files and disconnects. A notice after a
disconnect, and on the next launch, offers **Reveal in Finder** and **Dismiss**, with no close
button; Dismiss marks those edits as seen. An edit that has not been uploaded stays where the editor
saved it, under `~/Library/Application Support/Crane/Edited Files` in a folder named for the file
and the time, and keeps that file's real name. Crane never copies it and never deletes it at close.
On the next launch, Crane removes folders it can prove still hold exactly the downloaded file
unchanged; anything edited, unknown or unreadable stays and is shown in the notice. **Dismiss** only
hides the notice; kept edits stay in App Support until you delete them. The update auto-quit skips the
prompt.

---

## Terminal

Crane's local and SFTP/SCP panes include an interactive terminal. Click the
**Terminal** segment in the pane's header, or press **⌃&#96;** (Control-backtick), to swap that pane's
file browser for a login shell. Click the **Files** segment (or press **⌃&#96;** again) to return to
the files. The path row stays visible above the terminal.

- The shell keeps running while the file browser is visible. Switching back and forth preserves
  the scrollback and any running program.
- **⌘C**, **⌘V**, and **⌘A** work through the Edit menu; **⌘K** clears the terminal. Every other key,
  including **Tab**, goes to the shell. On Linux, **Ctrl+Shift+C** copies and **Ctrl+Shift+V** pastes,
  because the shell uses Ctrl+C and Ctrl+V itself.
- If the shell exits, the pane returns to the files and a toast reports it. Crane never reconnects
  the shell automatically; open a new one with the button or **⌃&#96;**.
- While a pane shows its terminal it is not a copy source or destination. **F5**, **F6**,
  pasting into it, drag and drop, New Folder, Move to Trash, Refresh, and Back/Forward do nothing.
  Transfers that were already queued or running continue.
- FTP, explicit FTPS, implicit FTPS, S3, SMB, and WebDAV panes show no terminal button.

### Local terminal

- Each Local pane has its own shell. The local shell is your login shell with `-l`, started in
  the pane's current folder at the moment you open it. If that account shell is missing or not
  executable, a plain `zsh` starts instead. It never follows later navigation, and Crane types
  nothing into it.
- If it cannot start, the pane stays on the files with an error toast. A shell that fails while
  open reports "Terminal closed: …". Quitting Crane or replacing
  the pane's backend (connecting the left pane to a server) closes it without a prompt.
- Closing one of two Local panes ends that pane's shell. The surviving pane keeps its own shell,
  its scrollback and anything running in it when it moves to the left position.

### SSH terminal

- The SSH shell starts in your login home, exactly like `ssh user@host`. Crane injects no commands
  or environment.
- It reuses the connection's host, port, user, and authentication (password, private key and
  passphrase, or SSH agent) over a **second SSH connection of its own**. Credentials never reach the
  renderer. Because it is a separate connection, servers with a per-user connection limit or
  `MaxStartups` see one more while the terminal is open.
- **⌘W** still disconnects the active remote pane, ending its shell.
- A file-session reconnect does not interrupt the shell, because the terminal has its own
  connection. Disconnecting the file session (the **×**, **⌘W**, or exhausted reconnect attempts)
  closes the shell too. Quitting Crane closes every shell.

---

## S3 connections

Choose **S3** in Quick Connect to browse one bucket with an optional starting key prefix. Each
connection is scoped to that bucket and prefix; Crane does not list your buckets or create them.
AWS S3 and MinIO are verified. Other S3-compatible services use the same settings but are not separately
verified. See [S3 connections](docs/s3-connections.md) for required IAM permissions and complete
behavior.

| Field                      | Notes                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Provider**               | **AWS or custom endpoint**; **Backblaze B2**, which derives the endpoint from the region and labels the keys **Key ID** and **Application key**; or **Google Cloud Storage**, which fixes the endpoint to `https://storage.googleapis.com`, the region to `auto`, and path-style addressing, and labels the keys **HMAC Access ID** and **HMAC Secret**. See [Google Cloud Storage](docs/s3-connections.md#google-cloud-storage). |
| **Endpoint**               | Optional `http(s)` origin for MinIO, Cloudflare R2, Wasabi, or another compatible service. Blank uses AWS. It must be an origin, without credentials or a path prefix.                                                                                                                                                                                                                                                            |
| **Region**                 | Required for request signing, including with a custom endpoint.                                                                                                                                                                                                                                                                                                                                                                   |
| **Bucket**                 | One existing general-purpose bucket.                                                                                                                                                                                                                                                                                                                                                                                              |
| **Starting Prefix**        | Optional key prefix. The pane's `/` is this prefix; blank means the bucket root. Shown as **Prefix** and stored as **Remote Path**.                                                                                                                                                                                                                                                                                               |
| **Access Key ID / Secret** | Static credentials. A **Session Token** is optional for temporary credentials.                                                                                                                                                                                                                                                                                                                                                    |
| **Path-style addressing**  | On by default for custom endpoints, off for AWS. Can be overridden per connection.                                                                                                                                                                                                                                                                                                                                                |

Pane paths are POSIX-like, and `/` is the configured prefix. A folder is a key prefix. If an object
and a folder share a visible name, Crane reports the ambiguity instead of merging them. The
connection root cannot be renamed or deleted. HTTPS certificates are always verified; there is no
insecure switch.

**Credential storage.** Each favorite keeps one encrypted, Keychain-backed secret blob containing a
versioned JSON payload with the secret access key and optional session token. For S3, the database
stores only the endpoint, region, bucket, addressing style, provider preset, prefix, and access key ID. The renderer
never receives the secret. When editing, a blank secret keeps the existing one; replacing the access key without a
session token stores long-term credentials; replacing only the session token requires re-entering the
access key and secret.

**Rename and delete.** A file rename copies then deletes the source, and refuses to overwrite an
existing destination. A folder rename snapshots and preflights every key, copies all objects, and only
then deletes the sources. It is **not atomic**: a copy failure leaves the sources intact, reports
how many objects were copied, and leaves any copies already made at the destination. A partial delete
reports the affected keys. Folder deletes are recursive, batched in groups of 1000, and remove the
live objects; bucket versioning or Cloud Storage soft delete may keep a recoverable copy.

**Transfers and cost.** Uploads stage as `.crane-<id>.crane-part`, then copy server-side to the
final key, so an existing object survives a failed replacement. Interrupted files involving S3 restart
from byte zero; Crane does not resume multipart uploads. Objects over 5 GB use multipart server-side
copy, except with the Google Cloud Storage preset, which always uses a single copy. Crashing or losing the endpoint can leave staging objects and incomplete multipart uploads
behind, which may cost storage; Crane never changes bucket lifecycle rules, so expire the `.crane-`
prefix yourself if needed.

**Limits.** S3 has no POSIX permissions, source modification time, symlinks, or free-space value.
Permissions are read-only, entries show synthetic modes, and ETags are opaque version tokens rather
than content hashes. Only connectivity failures pause and reconnect; access, signature, token, bucket,
and endpoint errors fail directly, and an expired token requires re-entering credentials. Credentials
never come from environment variables, shared AWS config, IAM roles, or SSO. Bucket administration,
access points, S3 Express, anonymous access, custom CAs, Requester Pays, SSE-C, ACL/policy/CORS
editing, version browsing, Object Lock, and Glacier are not supported.
S3 verification checks are opt-in and are not part of default CI.

---

## SMB connections

Choose **SMB** in Quick Connect to browse one shared folder on a Windows PC, Mac, NAS, or Samba
server. Each connection is scoped to that share; the pane's `/` is the share root. See
[SMB connections](docs/smb-connections.md) for the protocol details and test setup.

| Field        | Notes                                                                               |
| ------------ | ----------------------------------------------------------------------------------- |
| **Server**   | Hostname or IP of the file server. Port 445 by default.                             |
| **Share**    | The share name only, for example `Public`, without the server name or slashes.      |
| **Domain**   | Optional Windows domain or workgroup. Leave it blank for most home and NAS servers. |
| **Username** | An account on the server. Guest access is not supported.                            |
| **Password** | Stored in the favorite's encrypted secret blob, like other passwords.               |

Crane speaks SMB 2.1 and 3.x directly and signs in with NTLMv2. It signs and encrypts messages
whenever the server offers or requires it. SMB 1, Kerberos, and NTLMv1 are not supported.

**Transfers.** Uploads stage as `.crane-<id>.crane-part` and replace the destination with an
SMB rename, so an existing file survives a failed replacement. Interrupted SMB files restart from
byte zero. Optional SHA-256 verification works as for other protocols.

**Limits.** SMB shares expose no POSIX permissions to Crane, so permissions are read-only and
entries show synthetic modes. Copied files keep the upload time instead of the source modification
time. Crane does not identify server-side symlinks. Free space is not shown.

---

## SCP connections

Choose **SCP** in Quick Connect for an SSH server that has no SFTP subsystem, such as a router,
NAS, or embedded device. An SFTP attempt against such a server fails with a hint to use SCP; Crane
never switches on its own. SCP uses the same SSH sign-in (password, private key, or SSH agent),
host key checks, keepalive, compression, and terminal as SFTP. See
[SCP connections](docs/scp-connections.md) for the details.

**Requirements.** The account must be able to run `sh`, and the server needs `scp`, `stat` (GNU,
BusyBox, or BSD), and `xargs -0`, which standard Linux, BusyBox, BSD, and macOS systems include.
Crane browses by running short scripts over SSH exec channels; paths are always single-quoted and
sent on stdin, never through your login shell. Accounts restricted to `scp` alone (forced
commands, `scponly`, `rssh`) are not supported.

**Transfers.** Uploads stage as `.crane-<id>.crane-part` through `scp -t` with the exact size,
mode, and modification time, then replace the destination with `mv`. An upload counts only after
the remote `scp` confirms it. Interrupted SCP files restart from byte zero. Optional SHA-256
verification works as for other protocols.

**Limits.** No mid-file resume, no free space, and Dropbear servers cannot transfer filenames that
contain a newline.

---

## WebDAV connections

Choose **WebDAV** or **WebDAVS** (WebDAV over HTTPS) in Quick Connect to browse a Nextcloud,
ownCloud, Synology, Apache, nginx, or other WebDAV server. See
[WebDAV connections](docs/webdav-connections.md) for the protocol details.

| Field           | Notes                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------- |
| **Server**      | Hostname or IP, without `https://` or a path. Port 80 for WebDAV and 443 for WebDAVS by default.        |
| **Server Path** | Optional URL path that becomes the pane's `/`, for example `/remote.php/dav/files/alice` for Nextcloud. |
| **Username**    | An account on the server.                                                                               |
| **Password**    | Sent with HTTP Basic authentication. Use WebDAVS, or plain WebDAV only on a network you trust.          |

WebDAVS verifies the server certificate by default; **TLS Security** in the connection options can
turn the check off for a self-signed server you trust.

**Transfers.** Uploads stage as `.crane-<id>.crane-part`, finish only after the server confirms
the upload, and replace the destination with a `MOVE`, so an existing file survives a failed
upload. Interrupted WebDAV files restart from byte zero. Optional SHA-256 verification works as for
other protocols.

**Limits.** WebDAV exposes no POSIX permissions, so permissions are read-only and entries show
synthetic modes. Copied files keep the upload time instead of the source modification time. Digest,
NTLM, and OAuth sign-in are not supported, and free space is not shown.

---

## Host key verification

Crane uses _trust-on-first-use_, the same model as ForkLift and Transmit.

**The first time you connect to a host,** Crane shows a dialog with its key type and SHA-256
fingerprint. Compare it with a fingerprint from your provider's console or server administrator,
then click **Trust**. Crane stores the key, and you won't see the
dialog again.

**If a host's fingerprint changes,** Crane shows a more prominent warning with the old and new
fingerprints. The server was either rebuilt deliberately, or someone is intercepting your
connection, and the fingerprint alone cannot tell you which. Choose **Cancel** to reject it, or
**Trust New Key** only after verifying the change.

---

## Favorites

Saved connections live in the Favorites section of the sidebar, each with its color dot. The dot shows
the chosen label color, including a custom color picked in the Color picker.

| Action   | How                                                                                                                                                                     |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Save one | Turn on **Save as Favorite** in Quick Connect, then connect; click ★ **Add to Favorites** in a connected pane's header; or add one directly in **Settings → Favorites** |
| Connect  | Click it in the sidebar                                                                                                                                                 |
| Edit     | Right-click → **Edit**                                                                                                                                                  |
| Delete   | Right-click → **Delete**                                                                                                                                                |
| Reorder  | Drag it up or down the list                                                                                                                                             |

**Settings → Favorites** lists every saved connection in one place to connect, edit, reorder, or
delete it. See [Settings](#settings).

Favorites are stored in SQLite on your machine, alongside your settings. Crane encrypts passwords,
key passphrases, and S3 credentials with Electron's `safeStorage`, through macOS Keychain, Windows data
protection for your account, or your Linux desktop's keyring; the
database stores only nonsecret settings such as the authentication method, endpoint, region, bucket,
and whether a secret exists. SSH agent favorites store neither a key nor a secret and reconnect
through whatever key is loaded in your agent.

Favorites also record when you last used them.

Check **Hidden from agents** in a favorite's edit form to keep it, and its bookmarks, out of
[Agent access](#agent-access). Only you can change it.

## Bookmarks

Bookmarks save a folder, on your Mac or on a server, and list it in the sidebar's Bookmarks section
below Favorites. Each row shows the bookmark's name and, at its trailing edge, where it lives: **This
Mac** or the favorite it connects through. Hover a row for its full path and which pane it will open
in.

| Action  | How                                                                                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add     | **Bookmark This Folder…** from the Bookmarks section's **+** button (bookmarks the active pane), a pane's More (⋯) menu, or right-clicking empty space in a file list |
| Open    | Click it, or focus it and press Return                                                                                                                                |
| Rename  | Right-click → **Edit Bookmark…**                                                                                                                                      |
| Reorder | Drag it up or down the list, right-click → **Move Up** or **Move Down**, or focus it and press **⌥↑** or **⌥↓**                                                       |
| Remove  | Right-click → **Remove Bookmark**. The folder and any favorite are left untouched.                                                                                    |

Shift-F10 or the Menu key opens a focused bookmark's context menu. The dialog suggests the folder's
name as the bookmark name and shows the full path and the connection, without any secret. Adding a
folder that is already bookmarked keeps the existing bookmark and tells you its name.

**Server bookmarks** always connect through a saved favorite. Bookmarking a folder on a connection
that is not saved yet adds it to Favorites first, exactly like ★ **Add to Favorites**; **Cancel**
saves nothing. Opening a server bookmark reuses a pane that is already connected through the same
favorite and the same server, user and starting location, and navigates it to the folder. Otherwise
Crane connects in the pane a new connection would take, which the row's tooltip names along with the
server it would replace. The favorite's startup folders are not used, and the other pane is left
alone. If the folder no longer exists or the connection fails, the pane keeps what it showed.

**Mac bookmarks** open like a Devices or Folders item. When both panes show servers, they cannot
open until you disconnect one, and the row says so.

If a bookmark's favorite is deleted, or edited to point at a different server, user, port, SMB
share, WebDAV root, S3 bucket or S3 starting prefix, the bookmark stays in the list with a caution
icon and won't open. Click it or choose **Reassign…** to pick a favorite, or remove it. Renaming a
favorite or changing its startup folders keeps its bookmarks working.

Bookmarks are stored in the same SQLite database as favorites. They hold the folder path and the
favorite's non-secret connection details, never a password or key.

---

## Remote file management

Once a pane is connected, most local operations work the same way:

- **New folder**: ⇧⌘N
- **Rename**: Return
- **Delete**: ⌘⌫ (permanent, with a confirmation dialog; there is no server-side Trash)
- **Change permissions**: in [the inspector](#the-inspector)

**Right-click a remote file**: Edit in External Editor · Copy · Transfer to Local or the other
server · Rename · Delete · Refresh. Right-clicking a remote folder shows **Open** instead of Edit.

**Moves involving any remote pane are unsupported.** Copy the files, verify the result, then delete
the originals. F6 only moves between local panes.

---

## Transferring files

**Drag and drop** files from one pane to the other. Drop onto a folder to go inside it, or anywhere
else in the pane to drop at the current directory. The drop target highlights. Both panes can be
remote, so the same copy paths (F5, ⌘C/⌘V, drag and drop, and the row context menu) work between
two servers.

You can also drag files and folders from Finder onto either pane. A remote pane uploads them
into its current folder, or into the folder row you drop on; a local pane makes a local copy.
Finder drops always copy, and ⌘/⌥ are ignored. A local drop into the folder the items came from is
ignored, a folder dropped into itself is refused with a toast, and items without a Finder path
(such as an image dragged from a browser) are ignored. Panes that are loading, unavailable,
disconnected, or showing the terminal refuse the drop.

Use the keyboard instead: **F5** to copy to the other pane, **F6** to move (local only),
or **⌘C** and **⌘V** to copy and paste.

Copies go through the **transfer queue** in the floating transfer panel, including local copies.
The destination pane fills in item by item as each file or folder finishes, without a manual
refresh. Local moves run directly and support undo.

### How a transfer runs

1. **Enumerated first.** Crane walks the entire source tree before transferring any bytes, so the
   job's file count and total size are known from the start. The progress bar shows measured
   totals.
2. **Staged before replacement.** Crane writes each file to its own unique
   `.crane-<id>.crane-part` file. Separate jobs cannot share partial files, and an existing
   destination stays intact while Crane transfers its replacement.
3. **Verified before replacement.** Crane checks the staged size and confirms that the source size
   and modification time have not changed. Optional SHA-256 verification rereads the full source
   and staged copy before Crane stamps metadata and renames the file into place.
   Local copies and SFTP servers that support POSIX rename replace atomically. Other SFTP servers
   and FTP and FTPS use the server's rename behavior; if the server refuses the replacement, the
   job reports an error instead of deleting the original. S3 copies the staged object server-side to
   the final key, so the existing object survives a failed replacement. SMB replaces with a server
   rename, WebDAV with a `MOVE`, and SCP with `mv`. Crane reports a lost rename
   reply for inspection instead of retrying it silently.

Folder scans reuse directory-entry metadata instead of requesting it again for every child.
Transfers use the server's concurrency setting. Jobs sharing a server take turns, while jobs using
different servers can run together. Crane throttles progress updates to keep large batches
responsive.

With **Speed limit** on, all running jobs share one budget in the active **Speed units** (decimal
Mbps by default, or MB/s). Crane paces the pipeline in small slices, so the graph and the wire stay near the limit instead of bursting. A
server-to-server copy consumes two units per byte, one download and one upload, so it moves at about
half the limit and the network still stays within it. Local-to-local copies and **Edit** open/save
stay unlimited, while SHA-256 reads over a network count. The transfer panel shows a secondary-gray
gauge while the limit is on; its tooltip names the current limit and adds the half-speed note while
a server-to-server copy runs. Limit waits never count toward **Stall timeout**. S3 uploads send data
in 8 MB parts, so on the wire they arrive in short bursts; their average still respects the limit.

### Optional SHA-256 verification

Enable **Verify copied files with SHA-256** in **Settings → Transfers**. The default is off;
Crane captures the choice when a job is enqueued and retains it through pause, recovery, and retry.
For each file, it rereads the entire source and staged destination sequentially, checks source
size/modification time around those reads, and compares SHA-256 digests before replacement. This
also verifies the full file after checkpoint resume. It supports local, SFTP, SCP, FTP, FTPS, S3,
SMB, WebDAV, and remote-to-remote copies without server shell access (SCP itself needs a shell).

Read-back adds disk and network traffic and requires read permission on both files. A mismatch,
short read, or read-permission failure stops the file before replacement; verification never falls
back silently. **Retry** copies fresh staged content after an integrity failure. The panel shows
**Verifying…** and bytes checked separately from copied bytes; the job stays active and files count
as complete only after replacement. Pause/cancel, per-item controls, network recovery, and the stall
timeout apply during hashing. Interrupted digest passes restart from byte zero.

This compares bytes read at verification time. It is not a filesystem snapshot or proof of physical
disk durability, and cannot prevent another writer changing a file after it was checked.

### Queue controls

The transfer panel floats in the bottom-right corner of the workspace by default; **Settings ›
Appearance › Notification corner** moves it, along with toasts and the recovery notice, to the
bottom-left. It opens when a transfer starts; the chevron at its top collapses it to a summary card
with the overall progress and rate, so the panes stay usable while transfers run. The card's own
background is the progress fill: it tracks running progress and turns green when finished or red on
failure. Click the card or the chevron to open it again, and press **Escape** inside it to collapse
it. Toasts and the recovery notice stack above the panel in the shared corner.

The panel shows one row per selected item, each with its own progress bar, transfer rate, and
bytes moved. Selected folders are grouped into a single row that aggregates the files beneath them.
Each item row also names the files currently in flight.

| Button               | What it does                     |
| -------------------- | -------------------------------- |
| **Pause**            | Interrupts active streams        |
| **Resume**           | Continues the transfer           |
| **Retry**            | Re-runs a failed or canceled job |
| **Cancel**           | Stops and cleans up staged files |
| **Remove from list** | Clears a finished job            |

Each item row also has its own **pause**, **resume**, and **cancel** controls. Pausing one item
holds only its files while the rest of the job keeps transferring. Canceling an item stops its
files without canceling the other items in the job. The job-level controls still pause, resume, or
cancel everything at once.

**Advanced stats** in each item row shows a graph of transfer speed over the entire transfer, along
with measured average and median throughput (all-time and the last 30 seconds), elapsed time,
estimated time left, bytes moved, and file counts. Multi-item jobs also expose the same stats for the
whole job. The panel header summarizes active items, with an aggregate progress bar and combined
transfer rate.

**Clear** removes all finished jobs at once. The panel header shows aggregate progress across all
running jobs. These controls and the live progress reporting apply to every transfer direction,
including copies between two remote servers.

A canceled job keeps the progress it measured: its row shows **Canceled** with the bytes that
completed before cancellation, and a job canceled while scanning keeps the files and bytes discovered
so far. Staged partial files are cleaned up, so the reported bytes are the ones left on the
destination.

A job that a dropped connection paused shows **"Paused — connection lost"** and resumes
automatically. You cannot resume it manually; it waits for the network.

**If a transfer is interrupted,** local and SFTP transfers of at least 16 MiB resume from the last
destination-confirmed byte during the same job. Only bytes beyond that checkpoint are repeated.
Small files and transfers involving SCP, FTP, FTPS, S3, SMB, or WebDAV restart the affected file. Completed files stay complete
through pauses and automatic recovery. The **Retry** button re-scans and copies again: files the
canceled or failed attempt already completed stay in place when the source is unchanged, and only
the remaining files are copied. Conflicts are checked again for the rest.

**If a transfer stalls** (no bytes for 60 seconds, configurable via **Stall timeout**), Crane abandons
that channel and marks the transfer failed so you can **Retry** it once the connection recovers. Crane
retries transient stream and metadata failures up to five times with backoff; permission and disk errors
fail without repeated attempts. Network loss pauses the job during scanning, directory creation, and
copying until the session reconnects.

Cancellation cleans up the job's temporary files when the destination is reachable. A crash or an
unreachable server can leave identifiable partial files behind. Default verification uses sizes and
source modification times; enable SHA-256 for full-file read-back before replacement.

### Transfers after a quit or crash

Quitting Crane, or a crash or forced kill, doesn't lose a copy between local folders and SFTP, SCP,
FTP, or FTPS servers opened from a favorite, in any direction, including server to server. The quit
prompt says which transfers are kept for the next launch and which are canceled. Closing the last
window still cancels transfers.

On the next launch the transfer panel lists them under **Interrupted transfers**. Crane doesn't
connect until you choose **Review**. Review reconnects to each favorite (asking for a password or
passphrase once if none is saved, without storing it), checks that it is the same server and
account, and compares the checksums of the files already copied. The dialog shows the files kept,
the files to copy again, the files that need a decision because the destination changed, and the
bytes left. **Resume** removes the partial files the interrupted run left behind and copies the
interrupted files again from byte zero. **Discard** removes the record and the partial files it
recorded; if the destination can't be reached it stays listed with **Retry** and **Forget**.
Partial files Crane didn't record for that transfer are never removed.

S3, SMB, and WebDAV, unsaved connections, moves, deletes, editor uploads, and **Compare Folders…**
copies aren't kept; the panel says why when the transfer is queued. Turn this off with **Keep
unfinished transfers for next launch**. See [Transfer recovery](docs/transfer-recovery.md) for the
journal, cleanup rules, and limits.

---

## Comparing folders

**Compare Folders…** in a pane's **More** menu or background context menu compares the folders open
in both panes. It works between the local disk, SFTP, SCP, FTP, and FTPS in any combination,
including server to server. S3, SMB, and WebDAV panes show it disabled with the reason, as do two
panes on the same folder or on nested folders.

- The pane you open it from is the source. Switch between **Left to Right** and **Right to Left** in
  the dialog; each change starts a new scan.
- The scan reads both trees without writing anything, counts entries as it goes, and can be
  canceled. Each server connection serves one comparison request at a time, so browsing and
  transfers on it keep working.
- Hidden files are always included. Crane's `.crane-part` staging files are excluded and counted.
  Symbolic links are not followed.
- Rows show each side's size and modification time and a status: only in source, changed, same size
  and time, folder in both, only in destination, or blocked (file vs. folder, symbolic link,
  unreadable). "Same size and time" is a metadata match, not a checksum.
- Missing files and folders, empty folders included, are selected by default. Changed files must be
  selected by hand. Filters and sorting never change the selection.
- **Copy Selected…** shows the files created and replaced, folders created, and bytes, then sends
  the exact selection to the Transfers panel. Nothing is deleted, and files added after the scan are
  not copied.
- A file whose source or destination changed after the scan is stopped and left alone. A job that
  stops partway lists each file it did not copy and offers **Compare Again**.
- Files copied onto an FTP server without `MFMT` keep the upload time, so they show as changed the
  next time you compare.

Details are in [docs/directory-comparison.md](docs/directory-comparison.md).

## Conflicts

When a destination file already exists, the transfer pauses and asks:

| Choice        | Result                                        |
| ------------- | --------------------------------------------- |
| **Replace**   | Overwrite the destination                     |
| **Skip**      | Leave the destination alone, move on          |
| **Keep Both** | Write alongside it as `file (2).txt` and more |

Select **"Apply to all N remaining conflicts"** to answer once for the rest of the batch. Because
Crane collects conflicts against the plan built during enumeration, 400 conflicting files produce
one question, not 400.

Crane overwrites a file only when you choose to.

---

## The inspector

Press **⌘I** to toggle it. The inspector shows details for a single selected item:

- Name, kind, size, date modified, full path, and extension
- **Permissions matrix**: a grid of R/W/X checkboxes across Owner, Group, and Others, plus the
  octal value (`0644`) and the symbolic string (`-rw-r--r--`)
- **Inline preview** for supported images and text files up to the configured limit (1 MB by default)

**On a remote file, the permissions are editable.** Select checkboxes or enter an octal value to
change permissions on the server. S3 objects, SMB shares, and WebDAV servers have no POSIX permissions,
so their permissions are read-only. Local permissions are read-only.

---

## Editing remote files

Double-click a remote file, or right-click it → **Edit in External Editor**.

Crane downloads the file to its application data folder, opens it in your
default app for that file type, and polls for changes. The download is staged privately and published
into Edited Files only when complete, so an interrupted download never leaves a copy there and a file
already in the folder is never replaced.
Settled saves re-upload through `.crane-part` staging; a toast confirms each upload. When you close the window, quit, or disconnect, Crane aborts
any upload in progress and never starts a new one. If the latest local save is not confirmed
uploaded, the edited file stays where the editor saved it: **Edited Files**
(`~/Library/Application Support/Crane/Edited Files` on macOS), under a folder named for the server
and one named for the file and the time, holding the original file name. Every edit gets its own
folder. On the next launch, Crane removes folders it can prove still hold exactly the downloaded
file unchanged. Anything edited, unknown or unreadable stays, and a notice offers **Reveal in
Finder**, which opens Edited Files. **Dismiss** only hides the notice; kept edits stay in App
Support until you delete them. Closing the editor alone does not end monitoring. One residual: a
write made through a file the editor already holds open can land after Crane's final check, and
that late write is lost.

---

## Agent access

Agents such as Claude Code, T3 Code, and Claude Desktop can use Crane while it is open, over a
local MCP server. They can browse and read files on your favorites, transfer files, and manage
favorites and bookmarks. Turn it on in **Settings → Agent Access**, then copy the setup line for
your app. It is off by default, and Crane opens no network port.

| Access level                | What agents may do                                   |
| --------------------------- | ---------------------------------------------------- |
| **Read-only** (the default) | Browse and read text files. No downloads or changes. |
| **Ask for changes**         | Crane asks you before each change.                   |
| **Full access**             | Changes without asking.                              |

- Agents connect only through favorites, and never read or set passwords. A missing password is
  asked for in Crane and used once.
- Agent sessions don't appear in your panes. The toolbar's agent indicator lists each agent and its
  sessions, with a **Disconnect** button.
- Agent transfers join your transfer queue, labelled **Started by** and the agent's name. When an
  agent disconnects, its unfinished transfers are handed over to you and finish as if you had
  started them.

See [docs/agent-access.md](docs/agent-access.md) for the tools, the security model, and setup.

## Settings

Press **⌘,** or choose **Crane → Settings**. Settings opens as an in-window sheet with a 220px
sidebar: a search field, a Crane/version item that opens About, and seven navigation sections with
gradient icon tiles. **⌘F** or **/** focuses the search when not editing a field, and a matching section
opens from the results. Back and Forward in the title row track pages visited since Settings
opened; closing Settings resets that history. **⌘[** and **⌘]** also move Back and Forward. Escape
closes a nested dialog, cancels a shortcut recording or inline confirmation, clears a search, then
closes Settings, one layer at a time. The pages are General, Appearance, Favorites, Transfers,
Keybindings, Updates, Advanced, What’s New, and About.

### General

| Setting                    | Default   | What it does                                                                             |
| -------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| **Show hidden files**      | Off       | The same switch as **⇧⌘.** in the file browser.                                          |
| **Sort files by**          | Name, A–Z | Sort applied to both panes and to new listings.                                          |
| **Folders first**          | On        | Keep folders above files regardless of the sort key.                                     |
| **Calculate folder sizes** | Off       | Total each folder's contents instead of showing `--`. See [Folder sizes](#folder-sizes). |
| **Include remote folders** | Off       | Extends the above to connected servers. Only appears while folder sizes are on.          |
| **Preview files up to**    | 1 MB      | Largest file the inspector previews inline; larger files still show their metadata.      |

### Appearance

**Appearance**: System, Light, or Dark. System follows the macOS setting, including changes you
make while Crane is running.

**Row density**: Compact (the default) or Comfortable. Compact matches Finder's default row
height; the card previews the selected density.

**Notification corner** (Bottom right): places the transfer panel, toasts, and the recovery notice
in the bottom-left or bottom-right corner of the workspace.

**Window — Liquid Glass** (On): lets the desktop show through the sidebar and toolbar while the
panes, dialogs, and transfer panel stay solid. **Strength** runs from 0 (most solid) to 100 (most
transparent); 50 is the default and matches the standard look. **Color** is off at 0; at 1–100 the
window uses a more colorful native material with a shrinking mute layer. The card previews the
result live with captured native-material plates, and both settings save when you release the
slider. With Liquid Glass off, Crane uses opaque backgrounds and keeps the slider values; the
preview shows the same opaque surfaces rather than dimming. When macOS **Reduce Transparency** is on, the whole
group is disabled and a note explains that Crane is using solid backgrounds. Glass shows only while
Crane is the active window. Light glass uses a darker secondary text token so labels stay readable.
Linux has no such material, so Crane always uses opaque backgrounds there and hides this group.

**Show folder icons in path** (Off): under **Path bar**. Adds folder glyphs and › separators to
each pane's path row, with a live preview. The setting is stored as `showFolderIconsInPath`.

### Favorites

The **Favorites** tab manages every saved connection in one list. Each row shows its color label
(including a custom color), protocol, endpoint, and when it was last used.

| Action  | How                                                                                                                                                                                                                                                                                             |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add     | **Add Favorite…** opens the connection form. **Save** shows a spinner while Crane connects once and disconnects to test the details. If the test fails, the message stays in the form and **Save Anyway** persists the favorite; editing the connection details makes the next save test again. |
| Connect | **Connect** closes Settings and connects the pane the sidebar would use.                                                                                                                                                                                                                        |
| Edit    | The pencil button opens the same Edit Favorite form as the sidebar's context menu; saving or dismissing returns to this tab.                                                                                                                                                                    |
| Reorder | The up and down arrows move the favorite; the sidebar follows the new order.                                                                                                                                                                                                                    |
| Delete  | The trash button asks for confirmation, then removes the favorite and its saved secret.                                                                                                                                                                                                         |

Favorites can still be saved with **Save as Favorite** in Connect to Server or with ★ **Add to
Favorites** in a connected pane's header; the tab adds them without connecting a pane.

### Transfers

| Setting                                       | Default        | What it does                                                                                                                                                                                                                        |
| --------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Default concurrency**                       | 4              | 1-7. Seeds the concurrency field in Quick Connect; existing connections are unchanged.                                                                                                                                              |
| **Speed limit**                               | Off (100 Mbps) | 0.8-8,000 Mbps (0.1-1,000 MB/s), decimals allowed. One budget for all network transfers and network SHA-256 reads; server-to-server copies run at about half; local copies unlimited; limit waits never count toward Stall timeout. |
| **Default keepalive**                         | 15 s           | 0-300. Seeds the keepalive field; 0 disables keepalive.                                                                                                                                                                             |
| **Reconnect automatically**                   | On             | Reconnect dropped sessions with backoff instead of disconnecting.                                                                                                                                                                   |
| **Verify copied files with SHA-256**          | Off            | Reread full source and staged destination before replacement; adds traffic and requires read permission.                                                                                                                            |
| **Stall timeout**                             | 60 s           | Abandon a file after this long without progress.                                                                                                                                                                                    |
| **Retries per file**                          | 5              | Per-file retries after a dead channel before reporting failure.                                                                                                                                                                     |
| **Speed units**                               | Bits (Mbps)    | Display transfer speeds and the speed limit in bits per second (bps–Tbps) or bytes per second (B/s–TB/s); file sizes stay in bytes.                                                                                                 |
| **Speed window**                              | 30 s           | Trailing window for the transfer panel's average and median speeds.                                                                                                                                                                 |
| **Keep unfinished transfers for next launch** | On             | Quitting saves copies between local folders and saved SFTP, SCP, FTP, or FTPS servers for review and resume on the next launch. Applies to transfers queued after the change.                                                       |

### Agent Access

| Setting          | Default   | What it does                                                                                     |
| ---------------- | --------- | ------------------------------------------------------------------------------------------------ |
| **Agent access** | Off       | Opens the local socket agents connect to. Turning it off disconnects every agent, with handover. |
| **Permissions**  | Read-only | Read-only, Ask for changes, or Full access. Applies to each agent's next request.                |

Below them, the tab shows setup lines to copy for Claude Code, Claude Desktop, and other apps. See
[Agent access](#agent-access).

### Keybindings

**Every shortcut is customizable.** Settings → Keybindings lists each command with its current
shortcut, grouped as Navigation, Files, Transfers, and Panels. Each command has exactly one
shortcut. Click a chip group to edit it; a command with none shows **Assign**, which opens the
recorder. The **…** menu next to a shortcut offers **Unassign**. Escape cancels recording; click
elsewhere or move focus away for the same result.

A shortcut is valid when it has **⌘**, **⌃**, or **⌥**, or when it is a function key or a special
key (Return, Escape, Space, Tab, Delete, Backspace, or an arrow). ⇧ may be added. Bare letters,
digits, and symbols are rejected, as are modifier-only presses and combinations macOS owns (for
example **⌘Q**, **⌘Space**, **⇧⌘3**, **⌘X**, and **⌃⌘F**). Crane blocks a shortcut another
command already uses, names the owner, and keeps the recorder open.

Shortcuts marked **Built in; can't be changed** are selection movement (**↑**/**↓** and
**⇧↑**/**⇧↓**). **⌘F** and **/** inside Settings and **⌘K** inside the terminal are internal to
those views and are not listed.

A customized row shows a small dot and a reset button that restores that command. **Reset All to
Defaults…** sits at the bottom of the tab and restores every shortcut after an inline confirmation.
Edits save immediately.

**Open keybindings.json** opens the overrides file in `~/Library/Application Support/Crane/`
(`~/.config/Crane/` on Linux), next to `crane.db`. The file is optional and stores overrides only, keyed by command id:

```json
{
  "transfers.copyToOther": "f5",
  "panels.connect": null
}
```

A command absent from the file uses its default, and `null` means unbound. Crane writes the file in
registry order with 2-space JSON and a trailing newline, and drops an entry that matches its
default. Edits in your editor apply live. If the file is not valid JSON, Crane keeps the last good
bindings (defaults on launch), shows a warning banner in the tab, and raises a toast. Entries that
are individually invalid are skipped and listed in the banner while the rest still apply. Within the
file, earlier commands win a conflict, so both sides of a swap can be written at once.

Bindings follow the **physical key**, not the character the layout produces, so **⇧⌘.** stays on the
period key and **⌥** combinations match their position on non-US keyboards.

### Updates

The tab starts with an update card for the running version. **Check Now** / **Check Again** runs a
check immediately; the button reads **Checking…** for at least two seconds while it runs. An
available release shows **Update** (or **View Release** when Crane cannot
install it), and downloading shows progress in the card. Once the disk image is verified, the card
shows **Install Update**: clicking it starts the same five-second countdown as the sidebar button,
and **Cancel** stops it. The two switches below control automatic checks.

| Setting                             | Default | What it does                                    |
| ----------------------------------- | ------- | ----------------------------------------------- |
| **Check for updates automatically** | On      | Check GitHub Releases on launch and once a day. |
| **Include prerelease versions**     | On      | Include releases GitHub flags as prereleases.   |

### Advanced

| Setting            | Default  | What it does                                                         |
| ------------------ | -------- | -------------------------------------------------------------------- |
| **Upload delay**   | 800 ms   | Wait for an external editor to settle before uploading a saved file. |
| **Change polling** | 1000 ms  | How often Crane checks the editor's local copy for changes.          |
| **Upload timeout** | 60000 ms | Maximum duration of an external-editor upload.                       |

**Database path** lets you copy or reveal the SQLite file containing favorites, preferences, host
keys, and diagnostic transfer history. The history is not a resumable queue.

### What’s New

What’s New shows the release notes for the installed version, with every earlier version below it
as a row that expands. The notes come from `CHANGELOG.md`, bundled into the app at build time, so they
match the installed build and need no network. When an update is available, an **Available Update**
section at the top shows its notes from the GitHub release, with the same update button as
[Updates](#updates); a release without changelog notes links to its GitHub page instead. Links at the
bottom open every release on GitHub and the roadmap of planned features.

### About

The About tab shows the Crane version and description, then links to the GitHub repository,
release notes, and issue tracker. Manual update checks live in [Updates](#updates). It also provides:

- **Data collection**: states that Crane has no accounts and no telemetry.
- **Log file**: reveals the scrubbed log in Finder for a bug report.
- **Version info**: copies Crane, Electron, macOS, and architecture details to the clipboard.
- **License and credits**: the Apache License 2.0, copyright, the main libraries Crane is built
  with, and a link to Framwrk on GitHub.

The native **Crane → About Crane** panel stays deliberately minimal, showing just the app name,
version, and copyright. Use the settings tab for links and diagnostics.

Changes save without an OK button; numeric fields may commit when focus leaves the field.
Preferences live in the same local SQLite database as your favorites.

---

## Updates

Crane checks GitHub Releases on launch and once a day unless automatic checks are off in
[Settings](#settings). When a newer version is available, the **Update** button in the sidebar
footer replaces the old update toast; Settings → Updates shows the same status. Click the Update
button to check again at any time; each click runs a fresh check. The icon turns for about two
seconds while it checks (it stands still at 70% opacity with Reduce Motion) and switches to Download as soon as an
update is found. A check that never returns stops after 15 seconds and reports the failure. When
GitHub's hourly request limit is reached, the error names the time the limit resets; with
prereleases off and only prereleases published, the check reads "up to date" instead of an error.

GitHub prereleases are included by default; turn them off in [Settings](#settings). Version numbers
are plain `MAJOR.MINOR.PATCH`; Crane does not ship versions like `0.1.0-beta.1`.

Updates are not installed automatically; that requires code signing, which is not in place.
**Download** saves the disk image to `~/Downloads` and verifies its published SHA-256, but leaves
Crane running and stops at the ready state. Missing checksums or mismatches stop the update.
**Install Update** (the download icon becomes an apply arrow) starts a five-second countdown; click
the button again to cancel. Prerelease versions are labelled **(beta)**. At zero Crane opens the
verified disk image and quits, and you drag Crane into Applications. Opening the image cancels
active transfers, waits briefly for cleanup, then quits Crane; finish transfers first. If the
downloaded file is missing or changed, the button returns to Download so it can be fetched again.
If the image cannot be opened, Crane stays running with the ready state and an explanatory tooltip.
If a release has no disk image, the button opens the release page.

On Windows the download is an installer, saved to your Downloads folder. At zero Crane quits first,
then starts the installer, which replaces Crane and opens it again.

On Linux the download matches how you got Crane. An AppImage replaces itself under the same file name,
so launchers keep working, and opens again after Crane quits. A `.deb` opens in your software
installer, and then Crane quits. Any other copy opens the release page.

At the first launch after an update, a sheet shows up to three changes from the new version and
notes how many more there are and how many versions were skipped. **Continue** or Escape dismisses
it, and **See All Changes** opens Settings → What’s New. It appears once per version and never on
a fresh install or a downgrade.

---

## Logs and privacy

**Crane collects no telemetry.** Network traffic is for your server connections, GitHub Releases
update checks, and requested update downloads and checksums. Favorites, preferences, and transfer
history stay on your machine; files go to the destinations you choose.

Logs go to `~/Library/Logs/Crane/crane.log` (`~/.config/Crane/logs/crane.log` on Linux), rotating at
5 MB. Open them with **Help → Reveal Log in Finder**.

Crane does not log credentials, and it scrubs every line on the way to disk: it replaces inline
URL passwords, `password:` and `token:` assignments, and private-key bodies with `***`. The log is
intended for bug reports; review it for hostnames, file paths, or other sensitive details before sharing.

---

## Keyboard reference

These are the **defaults**. Every shortcut listed here (except selection movement) can be rebound in
[Settings → Keybindings](#keybindings).

### Navigation

| Key      | Action                     |
| -------- | -------------------------- |
| `↑`      | Move selection up          |
| `↓`      | Move selection down        |
| `⇧↑`     | Extend selection up        |
| `⇧↓`     | Extend selection down      |
| `⌘↓`     | Open / descend into folder |
| `⌘↑`     | Go to parent folder        |
| `⇥`      | Switch active pane         |
| `⇧⌘G`    | Go to folder               |
| `⌘R`     | Refresh                    |
| `⌘A`     | Select all                 |
| `Escape` | Clear selection            |
| `⇧⌘.`    | Show/hide hidden files     |

### Files

| Key   | Action                                                  |
| ----- | ------------------------------------------------------- |
| `↵`   | Rename                                                  |
| `⇧⌘N` | New folder                                              |
| `⌘⌫`  | Move to Trash (local) / delete (remote, confirms first) |
| `⌘Z`  | Undo rename or move                                     |

### Transfers

| Key         | Action                          |
| ----------- | ------------------------------- |
| `F5`        | Copy to other pane              |
| `F6`        | Move to other pane (local only) |
| `⌘C` / `⌘V` | Copy / paste across panes       |

### Panels

| Key      | Action                                                                                                                        |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `⌘I`     | Toggle inspector                                                                                                              |
| `⌘K`     | Connect to server                                                                                                             |
| `⇧⌘K`    | Open New Local Pane                                                                                                           |
| `⌘W`     | Disconnect from server; with two Local panes, close the active one; otherwise close the window when no other command holds ⌘W |
| `⌃&#96;` | Toggle the terminal on the active pane                                                                                        |
| `⌘,`     | Settings                                                                                                                      |

---

## Known limitations

Deliberate omissions in the beta, not bugs. Planned work is tracked in [ROADMAP.md](ROADMAP.md).

- **Moves involving remote panes**: copy, verify, then delete.
- **Symlink transfers**: links are skipped, not copied or followed.
- **Byte-level resume across app restarts, and SCP, FTP, FTPS, S3, SMB, and WebDAV checkpoints**:
  checkpoint resume covers only large local and SFTP files within a running job. After a restart,
  interrupted files are copied again from byte zero, and only local, SFTP, SCP, FTP, and FTPS
  copies between favorites are recovered.
- **Undo for transfers or deletes**: undo covers local rename and move only.
- **Search**: a good remote search needs server-side `find` with cancellation; a weak one is worse
  than none.
- **Directory tree sidebar, grid and column views, tabs, Finder tags**
- **S3 administration**: one bucket per connection, with no bucket creation or listing, access
  points, version browsing, Object Lock, Glacier, or ACL, policy, and CORS editing.
- **Atomic S3 folder rename**: folders are renamed by copying and then deleting, so a partial
  failure can leave copies behind.
- **SMB beyond NTLMv2 sign-in**: no Kerberos or Active Directory single sign-on, guest access, SMB 1,
  DFS, share browsing, or preserved modification times.
- **WebDAV beyond Basic sign-in**: no Digest, NTLM, or OAuth sign-in, locks, or preserved
  modification times.
- **SCP without a shell**: SCP browsing runs `sh` commands, so `scp`-only restricted accounts are
  not supported.
- **Mirroring and two-way sync**: Compare Folders copies one way and never deletes; there is no
  scheduled or saved sync.
- **Archive preview**
- **Custom themes**: light and dark, following the system or pinned in Settings.
- **Automatic updates**: they require code signing first.
- **Intel Macs, and Windows and Linux on Arm**: the beta ships arm64 for macOS, and x64 for Windows and
  Linux only.
- **Ejecting drives on Windows**: use File Explorer or the taskbar.
- **Ejecting drives on Linux**: only drives you plug in, which the desktop mounts under `/media` or
  `/run/media`. Others need an administrator.

Each omission keeps the beta focused on the core loop: browse, select, transfer, verify.
