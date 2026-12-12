# Black-box Electron UI regressions

These checks launch **the built Electron application**, with a new profile and disposable files.
They use the same CDP input transport as the original `file-list-focus.test.ts`, with real mouse,
wheel, and keyboard events. DOM queries observe controls and results; tests never call
`window.crane`, IPC handlers, renderer stores, or React internals. SHA-256 digests and filesystem
listings independently verify transfers. This is behavioral coverage, not screenshot baselining.

## Commands and prerequisites

Run from the repository root on a logged-in macOS desktop after the [source setup](../README.md#building-from-source).
Rebuild native modules and build the app first; the runner does neither implicitly:

```sh
bun run rebuild
bun run build
bun run test:ui:local
```

The local suite needs neither Docker nor Accessibility. It takes roughly 10 seconds on a warm
machine, including the 10,000-file fixture. Ordinary `bun test test-server` runs skip display
coverage. `CRANE_TEST_UI=1 bun test test-server/file-list-focus.test.ts` remains supported and now
runs these same five local scenarios.

Native Settings checks use System Events to deliver Command-comma to the owned Electron process:

```sh
bun run test:ui:native
```

Enable Accessibility and Automation access for the terminal/host running the command in macOS
System Settings → Privacy & Security. This suite fails if required desktop access is unavailable;
it never silently counts an unavailable interaction as passing. It changes only the temporary
Crane profile. It may bring its Electron window to the front; avoid typing into that window.

Server coverage requires Docker running, `ssh-keygen`, `ssh-agent`, `ssh-add`, `osascript`, and Swift
(the last two exercise native favorite context menus and Settings). It requires an **already
available** image built from this repository's `test-server/Dockerfile`, containing OpenSSH,
pure-ftpd, OpenSSL, and `tc`. The suite never installs tools, builds an image, pulls an image, or
uses the long-lived Compose services. Reuse a local Compose image (`docker compose images` shows its tag), or provision the declared
Dockerfile separately under your normal setup policy (`docker build -t crane-ui-test:local test-server`).
Then select that local tag:

```sh
CRANE_UI_SERVER_IMAGE=your-existing-test-server-image:tag bun run test:ui:integration
```

Do not point this at production servers. There are no external-host or credential options. The
runner creates three uniquely named containers with fresh homes and a fresh random password;
SSH private/host keys and the agent socket belong to the run. Only `127.0.0.1` ports are published.
A random port block between 40000 and 63039 supplies fixed control ports (so Docker restarts keep
the same endpoint) and 32 passive ports per FTP server. Occupied ports fail setup explicitly;
rerun after resolving the conflict. Each FTP server allows **64 clients and 64 clients per IP**.
The fixtures request `NET_ADMIN` solely for the delayed-listing test. Kernel `netem` support is
required for that case. No host network settings are changed.

The integration suite uses an unshaped loopback link and 128 MiB sparse source files to make
transfer controls observable. It waits for actual staging bytes before interrupting a transfer.
It does not characterize lossy-network throughput or assume FTP control status represents the
health of data channels. Allow several minutes and several GiB of free temporary disk space.
Run one UI suite at a time: native focus is a shared desktop resource.

For all source checks:

```sh
bun run lint
bun run typecheck
bun run test:offline
bun run rebuild
bun run build
bun run test:ui:local
```

CI and release builds run every offline regression in `test-server` via `bun run test:offline`,
not just the transfer subset. The macOS CI job builds/rebuilds the declared native dependency for
Electron and runs the local UI suite after the offline checks, uploading failure diagnostics for
seven days. Docker/native integration remains explicit; ordinary CI has no Docker or Accessibility
requirement. A CI runner that cannot launch Electron fails the UI step rather than silently
skipping coverage.

Offline edit-session regressions cover immediate saves, unchanged files, editor path replacement,
save debouncing, staged uploads, timeouts, aborted uploads, kept edit folders, name collisions,
corrupt or missing manifests, cleanup quarantine and the unseen notice.

## Automated coverage

| Suite | Scenarios and independent assertions |
| --- | --- |
| Local: navigation | Go to Folder; invalid path keeps input/error and accepts correction; Back/Forward; parent breadcrumb; Refresh discovers a newly created file |
| Local: sorting/selection | Natural Name ordering, folders first, Name/Size/Date Modified in both directions; single, command-multiple, shift-range, Select All, clear selection |
| Local: operations | Hidden toggle; New Folder retains focused rename input; creation/rename verified on disk; collision preserves both files; dialog input isolates delete/copy/new-folder shortcuts |
| Local: inspector | Empty, text, decoded PNG; filename width remains greater than 80px in an 820px viewport beside inspector |
| Local: virtualization | 10,000 entries, fewer than 100 rendered rows before/after real wheel scrolling; click final row and Arrow Up selection |
| Local: sidebar footer | Footer sits inside the sidebar; Settings opens from the footer and returns focus to it on close; Tab reaches Update and wraps to the first sidebar control |
| Local: live refresh | A file created outside Crane appears without Refresh within 3 s and without the pane ever showing aria-busy; after a second file, selection and scrollTop are unchanged |
| Local: update recheck | Every click runs a fresh check; the refresh icon spins for at least 2 s (static and dimmed to 70% under Reduce Motion); a found update switches to Download at once, otherwise the result lands after the hold |
| Local: terminal | The left pane opens a login shell from the header button; `pwd` matches the pane folder (after realpath), typed commands run, the shell's pid is unchanged across Show Files and ⌃&#96; (scrollback intact), and `exit` returns the pane to files with an ended toast and focus in the pane's grid |
| Local: custom label color | Connect dialog shows the nine label swatches in spec order; **Custom** starts as a rainbow ring and opens a picker on the blue preset; Esc and an outside click close only the picker, leaving the dialog open, and an unchanged first open restores the previous label; `f80` fills the swatch orange; `zz` never changes it and reverts to `FF8800` on leaving the field; Esc keeps the picked colour |
| Local: add to Favorites | A local pane never shows the header **Add to Favorites** star, including after navigating folders |
| Local: two local panes | ⇧⌘K opens Home in the right pane and focuses it; the toolbar button hides with two Local panes; a second shortcut does nothing; each pane keeps its folder, sort, selection, history and terminal; F5/F6/⌘Z and live refresh work between them; same-folder F6 does nothing; ⇧⌘K inside a focused terminal does not clear it; Close Local Pane moves the surviving pane and its shell (same pid and scrollback) to the left and re-arms its folder watch; ⌘W closes the active Local pane, ends its shell and leaves the window open; with both panes on terminals, closing the left one leaves focus in the surviving shell; sidebar Open in New Pane opens the clicked folder, stays greyed out while a connection opens and disappears only with two Local panes; rebinding updates the tooltip and the native shortcut |
| Local: terminal quit hygiene | With a local shell open, ⌘Q and closing the last window both leave no `zsh -l` or node-pty `spawn-helper` behind (checked with `pgrep`); killing the Crane process outright (SIGKILL) orphans the shell and helper by design and is out of scope |
| Native | Hidden-file, folder-size, remote-size, appearance, row-density, and SHA-256 verification settings persist across a full process restart; nested/empty folders total exactly 14 content bytes |
| Native: keybindings | Rebind New Folder from ⇧⌘N to ⌃N through the recorder; ⌃N creates `untitled folder` while ⇧⌘N does not; a ⌘I conflict shows the owner and saves nothing; the … menu unassigns the shortcut and Assign records it again; the binding survives a full restart; an external `keybindings.json` write updates the row live; Reset all restores defaults and empties the file |
| Native: close and quit guard | Default ⌘W closes an idle window; a paused local copy with a staged `.crane-part` shows the transfer confirmation, Escape keeps the window and job, and Close removes the partial file; rebinding Disconnect moves ⌘W to Close Window, where it is ignored while Settings is open; ⌘Q asks "Quit Crane?" before quitting with active work |
| Integration: authentication | First-use SFTP reject then accept; wrong password followed by corrected retry; trust survives process restart; changed key reject then explicit trust update; private-key path input; owned SSH-agent auth; self-signed FTPS reject followed by explicit fixture-only verification override |
| Integration: favorites | Create; native context-menu edit; password encrypted file exists with mode 0600; synthetic password absent from DB/WAL and blob; custom label picked in the Color picker shows on the sidebar dot and the Settings row; switching to the red preset and saving shows red while the custom swatch keeps the remembered colour; Cancel after a change leaves the saved red label; full restart and reconnect with saved password; delete removes secret and metadata, including after another restart |
| Integration: add to Favorites | A connected Quick Connect pane shows the header star, not a local pane; a same-tick double click creates exactly one Favorite at the top of the list, marked connected, with the toast and one encrypted secret while the synthetic password stays out of the DB; the star is hidden while connecting, after reopening the Favorite and for a same-identity Quick Connect; reconnect from the Favorite needs no password; deleting it while connected brings the star back; a keyboard save with Enter moves focus to More; connecting the left pane shows the star there and saving hides both |
| Integration: two local panes | ⇧⌘K asks **Disconnect from <host>?** next to a server; Escape keeps it connected and Disconnect replaces it with a Local pane; with two servers it replaces the active pane; disconnecting a left server keeps the local right pane and its folder (rule 8); a sidebar click with two servers asks first and Cancel leaves both; connecting over a Local pane shows no confirm; the same confirm appears once with a paused upload and the server is replaced |
| Integration: sizing | Actual remote SFTP folder displays 14 bytes, excluding nested directory metadata |
| Integration: terminal | SFTP pane opens a real shell from the header button; the prompt renders, typed commands run, hiding the terminal preserves scrollback, ⌃&#96; restores it, F5 from the local pane enqueues nothing, and `exit` returns the pane to files with an ended toast |
| Integration: SHA-256 | Verification enabled in Settings for all subsequent protocol transfers; delayed SFTP read-back shows Verifying and separate bytes checked while the original destination remains intact |
| Integration: SFTP, FTP, FTPS | Upload and download hash equality; Skip/Replace/Keep Both preserve expected originals/duplicate bytes; 43-item UI batch (40 files, empty file, Unicode/space/quote file, nested folder), including nested empty directory; recursive download verification |
| Integration: live refresh | A 43-item SFTP upload fills the destination listing while the job is still running, reaches the full count after completion, and never needs a manual Refresh |
| Integration: controls per protocol | Pause/resume; cancel/retry; real bytes staged before controls; old destination survives pause/cancel; eventual staging cleanup; permission-denied replacement then repair/retry; actual server stop/start and automatic recovery, ending with matching hashes |
| Integration: additional transfers | Each protocol: paused-source mutation fails safely and UI retry copies complete new version; per-item pause permits another item to finish, resume verifies both hashes; per-item cancel leaves other item intact |
| Integration: remote-to-remote | SFTP-to-FTP hash equality; Keep Both; replacement cancellation preserves old file and cleans staging; retry; restore local pane while keeping right connection |
| Integration: Finder drop | Finder files and a folder upload to the SFTP pane background and into a folder row with hash equality; the same paths copy into a local pane; same-folder local drops are ignored; a folder dropped into itself shows the refusal toast; a drop on a terminal-view pane is refused without a toast |
| Integration: stale listings | Confirm a listing is pending under server-side delay; disconnect right or restore local over left; assert throughout the delayed-response window that the remote backend never reappears |

These suites do not cover S3-compatible, SMB, SCP, or WebDAV connections. MinIO, AWS S3, and packaged-app S3 checks
are opt-in and are not part of default CI; see [S3 connections](s3-connections.md). The Samba check
is opt-in too; see [SMB connections](smb-connections.md). WebDAV is covered by the offline
`test-server/webdav.test.ts` suite; see [WebDAV connections](webdav-connections.md). SCP is
covered offline by `test-server/scp.test.ts` and by the opt-in `bun run test:scp` live check; see
[SCP connections](scp-connections.md).

A group passes only when every assertion returns successfully. Errors stop the suite and exit
nonzero; earlier passed groups are printed. An explicitly selected suite with missing prerequisites
fails (it is not reported as skipped). The local command names the unselected integration/native
coverage. The opt-in Bun test is the sole intentionally skipped UI test in ordinary offline runs.

Server restart recovery includes abruptly closed FTP/FTPS data streams. The offline transfer
regression destroys a stream mid-write to reproduce `ERR_STREAM_PREMATURE_CLOSE` and verifies
bounded-retry recovery, preservation of the original destination until success, and staging cleanup.

## Ownership, cleanup, and diagnostics

`run.ts` owns the temporary root, profile, Electron PID, agent PID and container names. `finally`
cleanup runs after assertion, setup, and transport failures. SIGINT/SIGTERM request interruption
at the next bounded operation and then run the same cleanup; no process-name kills or global
Docker cleanup are used. Electron is terminated, escalated only for that PID, and reaped before
profile removal. Container removal and agent termination are checked. A cleanup failure exits
nonzero and prints the owned root. As with any process, SIGKILL, host shutdown, or a dead Docker
daemon cannot guarantee cleanup; use the printed unique names/root to remove only that run.

Failures write ignored `.agents/artifacts/ui/<timestamp>-<case>/` diagnostics: screenshot, visible
UI text, relevant control geometry and Electron output. Synthetic passwords are redacted from text
logs and password inputs remain masked in screenshots. Keys, raw profile/DB contents, and secret
blobs are never copied to diagnostics. Docker's final log tail is printed with the password redacted.
Treat diagnostics as local test evidence, not as an application security audit.

To maintain the tests, add named scenarios in `local.ts` or `integration.ts`. Keep shared mechanics
in `electron.ts` limited to transport/input, selectors, bounded waits and owned-process shutdown.
Use accessibility names/roles and visible names instead of CSS classes where available. Assertions
throw; do not replace them with log-only results. Poll for asynchronous staging cleanup. Keep
fixtures independent of a developer's favorites, agent, servers, files and profile. A missing row
may be virtualized: the selection helper scrolls through the grid using wheel input.

## Remaining manual desktop checks

These are **not** claimed as automated by this suite. Use a separate disposable profile and fixtures,
never personal servers or files. Record OS version, app commit, result and any diagnostics.

| Interaction | Exact manual check |
| --- | --- |
| Native key picker | Connect → Private Key → Choose…; cancel once (path unchanged), then choose an owned generated key; verify path and successful fixture login. Automated integration types the path and verifies authentication, not the system picker. |
| Native menus | App → Settings… opens Settings; Command-comma while open does not close it; File → Disconnect from Server/Command-W disconnects the active remote (or the other connected pane when the active pane is local) and leaves the window open; with no server connected, Command-W closes the window; row context-menu Rename enters focused editing. Automated checks use Command-comma and favorite Edit/Delete only. |
| Two local panes: menus and dialogs | With two Local panes, File → Open New Local Pane is greyed and File → Close Local Pane replaces Disconnect from Server; with one Local pane the item reads Disconnect from Server and Open New Local Pane is enabled. The pane More (⋯) menu's Close Local Pane closes that pane and moves the surviving pane to the left slot, keeping its folder and terminal. Open Settings or Go to Folder and press ⇧⌘K: nothing opens behind the dialog. |
| Close and quit confirmation | With a paused transfer, connected server or pending edit upload, the red button, Window → Close Window or a rebound ⌘W shows "Close the window?"; Escape cancels; Close never uploads the edit, keeps the edited file, cancels transfers, removes `.crane-part` files and disconnects, leaving Crane in the Dock. ⌘Q shows "Quit Crane?" with the same counts; Quit exits. A recovery notice after a disconnect and on the next launch offers Reveal in Finder and Dismiss, with no close button. The update auto-quit must not show either prompt. With the default binding ⌘W disconnects instead, so use the red button, Window → Close Window or a rebound ⌘W for this manual check. |
| macOS Trash | Create a uniquely named disposable local file, select and Command-Delete; verify it leaves source and appears in Trash with identical bytes. Remove only that unique Trash fixture afterward. No suite writes to the user's Trash. |
| OS drag and drop | Use an actual mouse to drag selected local fixture to a remote pane, then verify destination SHA-256. Also drag a remote source to the other remote pane and verify bytes. No fabricated DataTransfer payload is a substitute. |
| Favorite reorder | Create three disposable favorites, drag first before third; expect insertion **before** target, restart and verify order; delete all three. Native edit/delete and reconnect are automated, reorder is manual. |
| Custom color eyedropper | In the Color picker, click the eyedropper and pick a screen colour; the swatch takes that colour. Start it again and press Esc during sampling: the colour is unchanged and the picker stays open. Run once on a Mac where Crane has no Screen Recording grant and record whether macOS asks for permission. The system sampler's own clicks and Esc must not close the picker or the dialog. |
| Add to Favorites per protocol | The automated suite talks to SFTP only. Against the opt-in servers (MinIO for `bun run test:s3`, Samba for `bun run test:smb`, the SCP server, and any WebDAV endpoint): Quick Connect without Save as Favorite, click ★ in the header, disconnect, then reconnect from the new Favorite without a prompt. Repeat once per protocol and record the result in the PR. |

### Verification record: November 10, 2026

Verified on macOS 27.0.1 (26A434), using the built app from `10df6cd` plus the offline-CI and
`ERR_STREAM_PREMATURE_CLOSE` retry changes committed in `2b9235a`. Lint, typechecks and build passed;
offline regressions passed 122 tests (one display-dependent skip), and Electron local, native and
integration suites passed 5/5, 1/1 and 21/21 respectively.

The separate disposable-profile desktop run passed the requested native-menu, Trash and drag
checks: Settings menu and repeated Command-comma; focused context-menu Rename; File → Close
Remote Pane and Command-W disconnecting the active remote while keeping the window open;
Command-Delete removing the source with identical SHA-256 bytes in Trash; and local → SFTP and
SFTP → FTP mouse drags with matching destination SHA-256 hashes. Native actions used macOS
Accessibility and OS mouse events (`CGEvent`), without fabricated drag payloads. These remain
explicit desktop checks rather than CI coverage. The key picker and favorite reorder were not
repeated in this run.

The first integration run exposed the FTPS premature-close failure; a reproducing offline test
failed before the retry fix and passed afterward. The final integration run included actual
stop/start recovery for all three protocols. Logs and the one-off desktop driver are retained
under the ignored `.agents/artifacts/2026-11-10-11-16-38-*` paths. All owned Electron processes,
containers, agents, profiles, fixtures and the uniquely named Trash file were removed.

Other limits: no hardware/1Password agent
approval, physical laptop sleep, malformed/encrypted private-key matrix, production certificates,
or arbitrary lossy-network profiles are covered. Connection-handshake cancellation is covered
offline by `test-server/connect-cancel.test.ts`, not by this suite; remote moves are unsupported.


### Optional transfer verification coverage

Offline tests inject same-size staged corruption (accepted by metadata mode, rejected by SHA-256),
source changes, truncated/oversized reads, read denial, digest stalls and acquisition stalls,
connection resets, and corruption before a resumed checkpoint. They cover empty files, known
digests, deferred restrictive permissions, pause/resume, item controls, shutdown, fresh staging on
manual retry, and same-session concurrency-one copies. Verification reads do not increase copy
counters. The native suite checks the switch survives a full process restart. Real-adapter
`server:verify:transfers` enables application SHA-256 verification, including same-session copies.

SHA-256 is opt-in: it rereads both files and can materially increase network traffic. Both source
and staging need read permission; denied reads fail before replacement. Digest equality describes
bytes read at verification time, not a snapshot or physical disk durability.


Verification record for optional SHA-256 transfers (November 10, 2026): lint, all typechecks, build,
and 150 offline tests passed (one intentional display-dependent skip). The built Electron app
passed local 5/5, native 1/1, and integration 22/22. Actual-adapter queue tests passed SFTP/FTP/FTPS
with read-only sources, full-file SHA-256 enabled, forced SSH disconnect/checkpoint resume, and
same-session copies at concurrency one. Disposable Docker fixtures used the existing local
`fix-q10-docker-loopback-ftps:latest` image; no images or tools were downloaded. Owned processes,
containers, profiles, and temporary files were removed. Logs are in ignored `.agents/artifacts/sha256-*`.
