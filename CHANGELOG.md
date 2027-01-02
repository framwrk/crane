# Changelog

All notable changes to Crane are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and Crane uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Releases before 0.10.0 shipped under the name
Pallet.

Add each user-facing change under `Unreleased` in the pull request that makes it. The release workflow publishes the
section for the tagged version as the GitHub Release notes. Planned features live in [ROADMAP.md](ROADMAP.md).

## [Unreleased]

## [0.21.0] - 2027-01-01

### Added

- Crane for Windows 10 and 11 (x64), with an installer that needs no administrator rights.
- Crane for Linux (x64), as an AppImage and as a `.deb` for Ubuntu and Debian.

### Fixed

- SCP: a folder you may open but not read now shows a permission error. It used to look empty, and a copy of it arrived empty.
- SCP: servers such as Debian and Ubuntu now say “permission denied” for a folder you can’t open, and Compare Folders lists it that way, instead of a general error.
- Windows: copying files on your computer, Compare Folders, and going up a folder now work with Windows paths.
- Windows: a file name on a server can no longer place a file outside the folder you copy to. Names Windows can’t store are skipped and listed when the transfer ends, and the rest of the files still copy.
- Windows: the terminal opens PowerShell. Ctrl+C copies selected text or stops the running command, and Ctrl+V pastes.
- Windows: the sidebar lists your drives by name, and finds Desktop, Documents, and Videos when they have been moved, as OneDrive does.
- Windows: menus and shortcuts use Ctrl and the usual Windows keys, such as F2 to rename and Delete to move to the Recycle Bin.
- Windows: closing the window quits Crane, and opening Crane again brings its window forward instead of starting a second copy.
- Windows: Agent access works.
- Windows: updates download the Windows installer, and it starts once Crane has quit.
- Linux: closing the window quits Crane, and opening Crane again brings its window forward instead of starting a second copy on the same data.
- Linux: menus and shortcuts use Ctrl and the usual PC keys, such as F2 to rename and Delete to move to the Trash. In the terminal, Ctrl+Shift+C copies and Ctrl+Shift+V pastes, so Ctrl+C still stops the running command.
- Linux: the sidebar shows File System, your Videos folder, and the drives you plug in, and finds folders with translated names. You can eject drives that you plug in.
- Linux: updates look for the AppImage or the .deb, whichever you have, instead of the macOS disk image. An AppImage is replaced in place and opens again.
- Linux: Agent access works, including from an AppImage.
- Linux: the window no longer shows stray pixels where macOS draws glass. Settings leaves out the glass options there.

## [0.20.0] - 2026-12-31

### Added

- Agent access: Claude Code, T3 Code, Claude Desktop, and other MCP apps can browse, read, and transfer files on your favorites and manage favorites and bookmarks while Crane is open. Turn it on in Settings → Agent Access. It is Read-only by default, with Ask for changes and Full access levels.
- A Hidden from agents option on each favorite keeps it and its bookmarks out of Agent access.
- Transfers started by an agent show who started them, and pass to you if the agent disconnects.

### Fixed

- Canceling or pausing a large file while it waits for its turn to copy now stops it. It used to copy anyway, and could replace the file at the destination.
- A transfer waiting for a free SFTP channel no longer waits up to 20 seconds after another channel fails, and one failed channel no longer interrupts the others waiting.
- FTP: deleting a large folder no longer fails after 20 seconds and drops the connection. You can keep browsing while it runs.
- FTP: opening a missing or unreadable folder shows an error instead of an empty folder.
- FTP: copying or comparing a folder that contains an unreadable folder now reports it instead of treating it as empty.
- FTP: creating a folder whose name is taken now fails instead of appearing to work.
- FTP: changing permissions on a server that can’t do it says so plainly.
- SCP: symlinks show the size and date of the file they point to, so their previews are no longer marked as cut short, and folder sizes count symlinks as they do on other connections.
- Remote folder sizes no longer show 0 for a folder that is missing or can’t be read.
- Creating a folder over SFTP or WebDAV where the name is taken says that it already exists.

## [0.19.0] - 2026-12-20

### Added

- Settings → What’s New shows the release notes for the installed version and every earlier one, plus the notes for an available update.
- After Crane updates, a one-time sheet summarizes what changed, with a link to the full notes.

## [0.18.0] - 2026-12-20

### Changed

- SFTP transfers multiplex channels, run folder operations in parallel, and reach much higher speeds on large files.
- SMB reads and writes are pipelined with dynamic credit windows.
- Local copies on APFS use copy-on-write clones, and copies within the same server run on the server instead of round-tripping through the Mac.

## [0.17.1] - 2026-12-18

### Fixed

- The release check no longer fails on dependency folders that share a name with forbidden paths.

## [0.17.0] - 2026-12-18

### Added

- Transfers are suspended on quit and recorded in a durable journal, so interrupted transfers can be reviewed and resumed after a restart.
- Compare Folders: a read-only comparison of two directories, with selected rows copied through the transfer queue.
- Bookmarks: save folders to a Bookmarks sidebar section and open them in the matching pane or a new connection.

### Changed

- The app icon uses the system dark background in Dark mode.

### Fixed

- Stalled SFTP uploads fail as retryable, and closed channels are evicted.
- Failed connects are cleaned up, host-key prompts are bounded, and browse operations time out.
- Hidden items are pruned from the selection, drops onto the item itself are ignored, symlinks are counted separately, and `~` is expanded in more paths.
- Comparison result headers stay aligned when scroll bars are always shown.

## [0.16.0] - 2026-12-12

### Added

- Open a second local pane with Open New Local Pane.
- Save the active connection as a favorite from the pane header.

### Changed

- Pane headers no longer show Connect and Disconnect buttons, toolbar padding is tighter, and the update button is larger.
- Shortcut modifiers are shown in Apple's menu order.

### Fixed

- The Connect dialog stays open during a slow disconnect.
- Pending listings resume and focus is kept when a local pane moves.

## [0.15.0] - 2026-12-10

### Added

- A transfer speed limit, set in Settings and shown as a gauge in the transfer panel.
- Custom favorite label colors with an in-app color picker and eyedropper.

### Changed

- Transfer speeds and the speed limit are shown in bits per second by default.
- Byte sizes match Finder's decimal precision.

### Fixed

- A failed folder watcher retries only when a new listing loads.

## [0.14.0] - 2026-12-09

### Added

- Open a local login shell in a pane's terminal.
- Drag files in from Finder.
- File listings refresh live when folder contents change.
- Checking for updates rechecks on every click.

### Fixed

- Terminals no longer steal focus when a shell opens, exits or fails.
- Finder drops onto unusable panes or unresolved destinations are refused.
- Live refresh stays steady under bursts of changes and watcher loss.

## [0.13.0] - 2026-12-08

### Added

- Closing a window or quitting with active transfers or edits asks for confirmation.
- Edited remote files are recovered after a crash, with a recovery notice in the toast stack.
- The notification corner setting also positions toasts.

### Fixed

- Remote commits are blocked after a transfer is aborted, including S3 and SCP.
- An idle ⌘Q quits immediately.
- Toasts stay inside the workspace and no longer block clicks or scrolling.

## [0.12.0] - 2026-12-07

### Added

- Settings and update controls in the sidebar footer.

### Fixed

- Invalid update downloads are recovered, and update errors are kept.

## [0.11.3] - 2026-12-07

### Changed

- New Hi-Vis app icon.

## [0.11.2] - 2026-12-07

### Changed

- New Liquid Glass app icon.

## [0.11.1] - 2026-12-06

### Fixed

- S3 errors are sanitized and download stream teardown errors are ignored.
- The connecting pane header matches the connected one.

## [0.11.0] - 2026-12-06

### Added

- A Liquid Glass appearance setting.

### Changed

- Redesigned window chrome, pane headers, sidebar, connect dialog, favorites manager, transfer panel and settings.

### Fixed

- Accessibility and contrast fixes across transfers, dialogs and focus rings.
- Repeatedly opening the same terminal waits for the shell to be ready.
- S3 and exhausted-authentication errors are sanitized.

## [0.10.0] - 2026-11-29

### Changed

- Pallet is now Crane.

## [0.9.0] - 2026-11-26

### Added

- SCP connections for SSH servers without SFTP.
- WebDAV and WebDAVS connections.
- Implicit FTPS connections on port 990.
- Google Cloud Storage and Backblaze B2 presets for S3 connections.

### Fixed

- Builds are ad-hoc signed so local network access works.

## [0.8.2] - 2026-11-24

### Added

- SMB share connections with NTLMv2 sign-in.
- Cancel an SFTP connection while it opens.

### Fixed

- Crane requests local network access for hosts on the LAN.

## [0.8.1] - 2026-11-20

### Added

- Customizable keybindings, with a Keybindings settings tab for recording and resetting shortcuts.
- `~` is expanded in favorite local paths.

### Changed

- The bottom transfer drawer is replaced by a floating transfer panel.

## [0.8.0] - 2026-11-19

### Added

- Interactive SSH shells in SFTP panes.

### Fixed

- Settings stays open while adding or editing favorites.

## [0.7.2] - 2026-11-19

### Added

- A Favorites settings tab to manage saved connections.
- Window size, position and maximized state are remembered.
- Eject mounted volumes from the sidebar context menu.

### Changed

- The favorites list is removed from Quick Connect.

## [0.7.1] - 2026-11-19

### Added

- Connections are saved as favorites after they succeed.

### Changed

- Simpler S3 endpoint and region fields with hints, and a restyled connection dialog.

## [0.7.0] - 2026-11-19

### Added

- S3-compatible remote connections.
- Optional SHA-256 verification of copied files before they replace the destination.

## [0.6.8] - 2026-11-10

### Fixed

- Prematurely closed FTP and FTPS data streams are retried.
- Edits saved before the first file poll are detected.

## [0.6.7] - 2026-11-10

### Added

- A skeleton placeholder while the remote pane connects.
- Motion across the interface.

### Fixed

- Temporary FTP restart errors are retried.
- Remote folder size totals stay consistent.
- Rename keeps focus, and file names stay readable.
- Hardened edit sessions, SFTP writes, FTPS uploads and pane swaps.

## [0.6.6] - 2026-11-06

### Added

- Pause, resume and cancel individual transfer items.
- A speed graph for each whole transfer.
- Per-item rows in the transfer queue.
- Progress feedback while a connection opens.

## [0.6.5] - 2026-11-05

### Added

- Download updates in the About panel with progress.

## [0.6.4] - 2026-11-05

### Changed

- Settings opens as an in-app dialog, organized into sections.

## [0.6.3] - 2026-11-05

### Added

- An About settings tab with app info and diagnostics.
- More configurable preferences.

## [0.6.2] - 2026-11-05

### Added

- Advanced stats and finish times on transfer rows.

### Fixed

- Multi-selection is kept when opening a context menu or dragging.

## [0.6.1] - 2026-11-05

### Added

- Measured speed stats on transfer rows.

### Fixed

- Retrying a canceled transfer keeps files that already finished.
- A case-only rename no longer overwrites a different file.
- Timestamps are kept on local copies and cross-volume moves.
- Active transfers are canceled before quitting.
- Update downloads are verified.
- SFTP host keys are stored by host, port and key type.
- Windows are sandboxed and renderer navigation is restricted.

## [0.6.0] - 2026-10-27

### Fixed

- Canceled transfers show measured progress.
- Remote-to-remote transfers cancel without finishing their scans.
- The app stays open when the update disk image fails to open.

## [0.5.1] - 2026-10-22

### Changed

- The app quits after the update disk image opens.

## [0.5.0] - 2026-10-21

### Added

- Remote-to-remote file transfers.
- SSH agent authentication for SFTP.

## [0.4.2] - 2026-10-20

### Changed

- Small-file SFTP uploads overlap their commits to cut round trips.

## [0.4.1] - 2026-10-20

### Added

- Download update disk images from the update toast.
- ⌘W disconnects the remote pane when it is selected.
- The database path is shown in Advanced settings.

### Changed

- SFTP transfers are pipelined to reach link speed.
- File panes and breadcrumbs use IBM Plex Mono.

### Fixed

- Navigation errors stay attached to the destination that failed.
- Settings controls and file rows have accessible names and states.

## [0.4.0] - 2026-09-12

### Added

- FTP and FTPS connections.
- Transfer to Remote and Transfer to Local in row context menus.
- Light and System appearance choices.
- Optimal and performant network profiles.

### Changed

- Transfer progress updates every 100 ms, and transfers are more robust.

### Fixed

- Drag and drop into empty folders and within the same folder.

## [0.3.0] - 2026-08-27

### Changed

- The sidebar uses Liquid Glass.
- SFTP connections open in a dialog.
- Refreshed color palette.

## [0.2.0] - 2026-08-15

### Added

- A Settings window, including the database location.
- Folder size calculation.
- Movies, Music and Pictures in the sidebar.

### Changed

- The left pane is local and the right pane is remote.

### Removed

- Windows and Linux builds.

## [0.1.0] - 2026-08-03

### Added

- First release: a macOS file manager for SFTP connections.

[Unreleased]: https://github.com/framwrk/crane/compare/v0.21.0...HEAD
[0.21.0]: https://github.com/framwrk/crane/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/framwrk/crane/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/framwrk/crane/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/framwrk/crane/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/framwrk/crane/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/framwrk/crane/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/framwrk/crane/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/framwrk/crane/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/framwrk/crane/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/framwrk/crane/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/framwrk/crane/compare/v0.11.3...v0.12.0
[0.11.3]: https://github.com/framwrk/crane/compare/v0.11.2...v0.11.3
[0.11.2]: https://github.com/framwrk/crane/compare/v0.11.1...v0.11.2
[0.11.1]: https://github.com/framwrk/crane/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/framwrk/crane/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/framwrk/crane/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/framwrk/crane/compare/v0.8.2...v0.9.0
[0.8.2]: https://github.com/framwrk/crane/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/framwrk/crane/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/framwrk/crane/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/framwrk/crane/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/framwrk/crane/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/framwrk/crane/compare/v0.6.8...v0.7.0
[0.6.8]: https://github.com/framwrk/crane/compare/v0.6.7...v0.6.8
[0.6.7]: https://github.com/framwrk/crane/compare/v0.6.6...v0.6.7
[0.6.6]: https://github.com/framwrk/crane/compare/v0.6.5...v0.6.6
[0.6.5]: https://github.com/framwrk/crane/compare/v0.6.4...v0.6.5
[0.6.4]: https://github.com/framwrk/crane/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/framwrk/crane/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/framwrk/crane/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/framwrk/crane/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/framwrk/crane/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/framwrk/crane/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/framwrk/crane/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/framwrk/crane/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/framwrk/crane/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/framwrk/crane/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/framwrk/crane/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/framwrk/crane/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/framwrk/crane/releases/tag/v0.1.0
