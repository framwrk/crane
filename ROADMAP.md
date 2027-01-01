# Roadmap

Features planned for Crane. This is not a promise of order or dates: items move when they are ready, and plans
change. For what has already shipped, see [CHANGELOG.md](CHANGELOG.md).

How an item moves:

1. **Planned**: add it under `Planned`, in the area it belongs to.
2. **Implemented**: the pull request that lands it moves the item to `Implemented` and adds the user-facing change
   under `Unreleased` in [CHANGELOG.md](CHANGELOG.md).
3. **Released**: when a release is cut, its changelog section already describes these items, so they are deleted from
   `Implemented`. The release workflow fails while `Implemented` still lists anything.

## Implemented

Merged to `main` and waiting for the next release.

_Nothing yet._

## Planned

### Transfers

- **Moves involving remote panes**: move files to or from a server in one step, rather than copying, verifying, and
  deleting by hand.
- **Symlink transfers**: copy links as links, or follow them, instead of skipping them.
- **Resume after restart for every protocol**: byte-level resume after Crane restarts, and checkpoints for SCP, FTP,
  FTPS, S3, SMB, and WebDAV, so interrupted files continue rather than start over.
- **Undo for transfers and deletes**: extend undo beyond local rename and move.
- **Mirroring and two-way sync**: saved and scheduled syncs, including deletes, beyond Compare Folders' one-way copy.

### Browsing

- **Search**: remote search backed by server-side `find`, with cancellation.
- **More views**: a directory tree sidebar, grid and column views, tabs, and Finder tags.
- **Archive preview**: look inside archives without extracting them.

### Protocols

- **S3 administration**: bucket listing and creation, access points, version browsing, Object Lock, Glacier, and ACL,
  policy, and CORS editing.
- **Atomic S3 folder rename**: rename folders without a copy-then-delete that can leave copies behind on failure.
- **SMB sign-in and features**: Kerberos and Active Directory single sign-on, guest access, DFS, share browsing, and
  preserved modification times.
- **WebDAV sign-in and features**: Digest, NTLM, and OAuth sign-in, locks, and preserved modification times.
- **SCP without a shell**: support `scp`-only restricted accounts, which cannot run the `sh` commands browsing needs.

### App

- **Code signing and automatic updates**: sign and notarize Crane on macOS, and sign it on Windows, so updates can install themselves.
- **Intel Mac builds**: ship an x64 or universal build alongside arm64.
- **Windows on Arm builds**: ship an arm64 build alongside x64.
- **Custom themes**: themes beyond light and dark.
