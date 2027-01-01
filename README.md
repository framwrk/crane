<div align="center">

# Crane

**A free and open-source dual-pane file manager for macOS, Windows, and Linux.**

Connect to servers over SFTP, SCP, FTP, explicit or implicit FTPS, SMB, or WebDAV, or to
S3-compatible object storage, and move files between your computer and remote locations.

[![Release](https://img.shields.io/github/v/release/framwrk/crane?sort=semver&label=release)](https://github.com/framwrk/crane/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows%20x64%20%7C%20Linux%20x64-black.svg)](FEATURES.md#known-limitations)
[![Built with Bun](https://img.shields.io/badge/built%20with-Bun-f472b6.svg)](https://bun.sh)

[Download](#installing) · [Features](#features) · [Build from source](#building-from-source) · [Contributing](#contributing) · [License](#license)

</div>

![Crane with a local folder and an SFTP server side by side, uploading a file](assets/crane-hero-dark-backdrop.png)

## Features

Crane pairs a Finder-familiar local pane with a remote pane. The left pane starts on your Mac and
the right pane is the server. Press **⌘K** to connect, select a file, and press **F5** to send it to
the other pane. Replace the local pane with a second server from the toolbar to transfer between
remote hosts.

- **SFTP, FTP, and FTPS (explicit or implicit):** password or private-key authentication, plus SSH
  agent authentication for SFTP (including 1Password's agent), per-connection keepalive, concurrency,
  and compression options, and SSH trust-on-first-use host key verification.
- **SCP for SSH servers without SFTP:** routers, NAS boxes, and hardened hosts that lack the SFTP
  subsystem work over SCP with the same SSH sign-in and host keys. See
  [SCP connections](docs/scp-connections.md).
- **SFTP + SSH terminal:** open an interactive login shell in either SFTP or SCP pane with the pane's
  terminal button or **⌃&#96;**. The shell reuses the connection's credentials over a second SSH
  connection, keeps running while you browse files, and closes with the file session.
- **S3-compatible storage:** connect to one bucket with an optional starting prefix on AWS S3 or a
  custom http(s) origin such as MinIO, Cloudflare R2, or Wasabi, using a static access key and optional
  session token. A **Backblaze B2** preset derives the endpoint from the region and uses B2's Key ID
  and Application key. See [S3 connections](docs/s3-connections.md) for fields, IAM permissions, B2
  notes, and limitations.
- **Google Cloud Storage:** a provider preset on S3 connections that signs in with an HMAC key and
  fills in the Cloud Storage endpoint and region. See
  [Google Cloud Storage](docs/s3-connections.md#google-cloud-storage) for key setup and IAM roles.
- **SMB file shares:** connect to one share on a Windows PC, Mac, NAS, or Samba server with a
  username and password. Crane speaks SMB 2.1 and 3.x with NTLMv2 sign-in, and signs and encrypts
  traffic when the server offers it. See [SMB connections](docs/smb-connections.md).
- **WebDAV and WebDAVS:** connect to Nextcloud, ownCloud, Synology, or any WebDAV server over HTTP
  or HTTPS with a username and password, optionally scoped to a server path. See
  [WebDAV connections](docs/webdav-connections.md).
- **Remote to remote:** replace the local pane with a second server from the toolbar, then copy
  between the two remote panes with F5 or drag and drop. Same-server copies over SFTP (`copy-data`),
  S3, WebDAV, and SCP run server-side when supported, and same-volume macOS APFS local copies use
  copy-on-write clones, falling back to streaming otherwise.
- **Real transfer totals:** Crane enumerates every job before the first byte moves, so progress
  bars show actual totals. Files are written to staged temporary files, verified, and renamed into
  place, so a failed transfer leaves the existing destination intact. Enable **Verify copied files
  with SHA-256** in Settings → Transfers for full source/staged-copy read-back before replacement.
  It is off by default, adds disk/network traffic, and requires read permission on both files.
- **Automatic recovery:** a dropped Wi-Fi connection or a sleeping laptop pauses the queue, and
  Crane resumes it with backoff after the connection returns. Large SFTP transfers keep a deep
  request pipeline in flight — so throughput is not one round trip per chunk — and resume from the
  last destination-confirmed byte. Crane abandons stalled channels after the stall timeout and marks the transfer failed so it can be retried.
- **Transfers survive a quit or crash:** copies between local folders and saved SFTP, SCP, FTP, or
  FTPS servers are listed under **Interrupted transfers** on the next launch. Review checks the
  files already copied by checksum, and Resume copies only the rest, restarting interrupted files
  from the beginning. See [Transfer recovery](docs/transfer-recovery.md).
- **Keyboard-first:** F5 to copy across panes, F6 to move between local panes, ⌘K to connect, Return to rename, ⌘⌫
  to move files to the Trash, and ⌘⇧. for hidden files. Every shortcut is customizable in Settings →
  Keybindings. The full list, including the known limitations, is in [FEATURES.md](FEATURES.md).
- **Favorites with encrypted secrets:** connections are saved in SQLite on your machine. Crane
  encrypts passwords, key passphrases, and S3 credentials through macOS Keychain, or Windows data
  protection for your account, and stores no secrets in the database. SSH agent favorites store neither a key nor a secret.
- **Compare Folders:** compare the folders in both panes (local, SFTP, SCP, FTP, or FTPS), review
  what is missing or changed, and copy the rows you pick in one direction. Comparing writes nothing,
  the copy never deletes, and files that changed after the scan are stopped rather than overwritten.
  See [Directory comparison](docs/directory-comparison.md).
- **Folder bookmarks:** bookmark a folder on your Mac or a server from the sidebar or a pane's menu.
  Opening one reuses a pane already on that server or connects through its saved favorite.
- **Built for large directories:** virtualized file lists render 10,000-entry folders without
  loading every row, and optional folder-size calculation walks only the rows on screen.
- **Inspector:** a permissions matrix with octal and symbolic views (editable on remote files),
  inline image and text preview, and full path details.
- **No telemetry:** no analytics or crash reporting. Network traffic is for your server connections,
  GitHub Releases update checks, and update downloads you request.

See [FEATURES.md](FEATURES.md) for everything Crane can do, including the complete keyboard
shortcuts and a candid list of what it doesn't do yet. [ROADMAP.md](ROADMAP.md) lists what is planned,
and [CHANGELOG.md](CHANGELOG.md) what each release changed.

## Installing

### macOS

Requires macOS 13 or later on Apple silicon (arm64).

Download the `.dmg` from the [Releases page](https://github.com/framwrk/crane/releases), open it,
and drag **Crane** to your Applications folder.

#### First launch and Gatekeeper

**Crane is not code-signed or notarized.** macOS refuses to open the app on the first launch.

To open it anyway:

1. Double-click **Crane** in Applications, then click **Done**.
2. Open **System Settings → Privacy & Security**, and scroll to the **Security** section.
3. The Security section shows _"Crane was blocked to protect your Mac."_ Click **Open Anyway**,
   then confirm.

Crane opens normally from then on.

If that option does not appear, clear the quarantine attribute manually:

```bash
xattr -cr /Applications/Crane.app
```

Then launch the app again.

### Windows

Requires Windows 10 or 11 on a 64-bit Intel or AMD processor (x64).

Download `crane-VERSION-setup.exe` from the [Releases page](https://github.com/framwrk/crane/releases)
and open it. It installs Crane for your account only and doesn't ask for administrator rights.

**The installer is not code-signed.** If Windows shows _"Windows protected your PC"_, click
**More info**, then **Run anyway**.

Shortcuts use Ctrl where this documentation shows ⌘. Settings → Keybindings lists the Windows keys.

### Linux

Requires a 64-bit Intel or AMD processor (x64) and a distribution as recent as Ubuntu 22.04 or
Debian 12. Download one of these from the [Releases page](https://github.com/framwrk/crane/releases):

- **`crane-VERSION.deb`** for Ubuntu, Debian, and distributions based on them. It adds Crane to your
  applications menu:

  ```bash
  sudo apt install ./crane-VERSION.deb
  ```

- **`crane-VERSION.AppImage`** for other distributions. It runs without being installed:

  ```bash
  chmod +x crane-VERSION.AppImage
  ./crane-VERSION.AppImage
  ```

Prefer the `.deb` where it works: on Ubuntu 24.04 and later the AppImage has to run without
Chromium's sandbox, which the `.deb` keeps.

Crane saves passwords only when your desktop has a keyring, such as GNOME Keyring or KWallet.

Shortcuts use Ctrl where this documentation shows ⌘. Settings → Keybindings lists the Linux keys.

## Building from source

Requires Node.js, [Bun](https://bun.sh), and a C++ toolchain: the Xcode command line tools on macOS, the
Visual Studio 2022 C++ build tools and Python on Windows, or `g++`, `make`, and Python on Linux. CI uses Node.js 24 and Bun 1.4.3. `npm`, `pnpm`, and `yarn` are untested.

```bash
git clone https://github.com/framwrk/crane.git
cd crane
bun install --frozen-lockfile
bun run rebuild     # rebuild native modules against Electron's ABI
bun run dev         # run in development
bun run build:mac   # produce a .dmg in dist/ (on macOS)
bun run build:win   # produce an installer in dist/ (on Windows)
bun run build:linux # produce an AppImage and a .deb in dist/ (on Linux)
```

See [macOS packaging](docs/macos-packaging.md) for archive checks and the release workflow,
[Windows packaging](docs/windows-packaging.md) for the installer, and
[Linux packaging](docs/linux-packaging.md) for the AppImage and the `.deb`.

### Checks

```bash
bun run lint
bun run typecheck
```

## Testing

### Offline tests

The offline suite covers deterministic filesystem and fault-injection scenarios without Docker. It
includes 2,100-file folders, checkpoint resume, pausing and canceling, conflicting names, source
changes, safe replacement, and simulated window closure/reopening during transfers. Broadcasts skip
destroyed windows and isolate send failures per recipient so renderer delivery cannot interrupt copying:

```bash
bun run test:offline
```

CI and release builds run this full suite, including authentication, update downloads, navigation,
editing, folder sizing, local copy/rename, host keys, transfer history/shutdown, and packaging
regressions. The display-dependent test is skipped here and run separately by CI as
`test:ui:local`. Use `bun run test:transfers` for just the transfer subset.

SSH agent authentication is covered against a temporary local `ssh-agent`, including missing and
dead `SSH_AUTH_SOCK` paths and a successful login:

```bash
bun run test:agent
```

### Black-box UI regression

Build once, then run the fast local suite against the real Electron app with a fresh temporary
profile and files (rebuild native modules first if you have not already):

```bash
bun run rebuild
bun run build
bun run test:ui:local
```

`bun run test:ui:native` checks native Settings persistence and folder sizes (macOS desktop and
Accessibility access required). `CRANE_UI_SERVER_IMAGE=<existing-local-image> bun run test:ui:integration`
checks connections, favorites, and UI transfers against three owned disposable Docker servers;
it never pulls images or uses your Compose servers. To run all offline and UI suites together in a single pass (~30s on a warm machine), run
`CRANE_UI_SERVER_IMAGE=<existing-local-image> bun run test:all`.
See [UI regression coverage and prerequisites](docs/ui-regression.md) for setup, exact
automated/manual coverage, cleanup, and failure diagnostics.

The previous `CRANE_TEST_UI=1 bun test test-server/file-list-focus.test.ts` entry point remains
supported and runs the same local checks. Ordinary offline runs skip this display-dependent test.

### Local test servers

Docker is required. Start local SFTP, FTP, and explicit FTPS servers in the background:

```bash
bun run server
```

The servers simulate a constrained connection by default for uploads, downloads, and FTP and FTPS
passive data connections. Choose a profile when starting or recreating them:

| `CRANE_TEST_NETWORK`  | Download     | Upload       | Added delay, each direction | Packet loss, each direction |
| --------------------- | ------------ | ------------ | --------------------------- | --------------------------- |
| `performant`          | 1000 Mbit/s  | 1000 Mbit/s  | 1 ms                        | 0%                          |
| `optimal`             | 100 Mbit/s   | 50 Mbit/s    | 10 ms ± 2 ms                | 0%                          |
| `realistic` (default) | 10 Mbit/s    | 2 Mbit/s     | 40 ms ± 10 ms               | 0.1%                        |
| `weak`                | 1.5 Mbit/s   | 0.5 Mbit/s   | 150 ms ± 50 ms              | 2%                          |
| `offline`             | n/a          | n/a          | n/a                         | 100%                        |
| `off`                 | Unrestricted | Unrestricted | None                        | None                        |

These are synthetic test presets, not measurements of a particular network. The default adds roughly
80 ms of round-trip latency before queuing and retransmissions; `weak` adds roughly 300 ms, while
`optimal` and `performant` add roughly 20 ms and 2 ms for high-throughput and low-latency checks.
`performant` still shapes traffic, so it exercises throttling at gigabit rates; only `off` removes
shaping entirely. Bandwidth is shared by all connections **per server**, not allocated separately to
every transfer. Packet loss is random, so repeated runs can behave differently. TCP can recover from
some loss, so runs on these profiles can still succeed.

```bash
CRANE_TEST_NETWORK=weak bun run server
CRANE_TEST_NETWORK=off bun run server
```

Override individual settings with `CRANE_TEST_DOWNLOAD_KBIT`, `CRANE_TEST_UPLOAD_KBIT`,
`CRANE_TEST_DELAY_MS`, `CRANE_TEST_JITTER_MS`, and `CRANE_TEST_LOSS_PERCENT`. Rates are positive
whole numbers in kilobits per second; delay and jitter are nonnegative whole milliseconds, with
jitter no greater than delay. Loss accepts 0-100, including decimals. `off` and `offline` ignore
these overrides. For example, use a slower but deterministic link for a timing test:

```bash
CRANE_TEST_DOWNLOAD_KBIT=2000 CRANE_TEST_UPLOAD_KBIT=500 \
  CRANE_TEST_JITTER_MS=0 CRANE_TEST_LOSS_PERCENT=0 bun run server
```

The containers use Linux `tc` (netem) and a virtual Ethernet pair to shape both directions. They
require `NET_ADMIN` (granted by Compose) and Docker kernel support for netem and veth. Startup fails
if shaping cannot be applied; the containers do not fall back to an unrestricted connection. See the
[netem manual](https://man7.org/linux/man-pages/man8/tc-netem.8.html) for timing limitations. This
affects only the test containers, not the rest of your computer's network.

To simulate a connection dropping during a transfer without restarting the server, apply an outage,
then restore the startup settings in a separate command when you are ready:

```bash
docker compose exec -e CRANE_TEST_NETWORK=offline sftp test-server-network
# Resume the connection using this container's original environment:
docker compose exec sftp test-server-network
```

Replace `sftp` with `ftp` or `ftps` to affect that server. A short outage may stall and recover; a
longer one can trigger application timeouts. Live changes last until you reapply them or the
container restarts. Inspect active rules and packet and drop counters with:

```bash
docker compose exec sftp test-server-network status
```

Connect from Crane with these test-only credentials:

| Protocol      | Server      | Port   | Username | Password | Remote path   |
| ------------- | ----------- | ------ | -------- | -------- | ------------- |
| SFTP          | `localhost` | `2222` | `crane`  | `crane`  | `/home/crane` |
| FTP           | `localhost` | `2121` | `crane`  | `crane`  | `/`           |
| Explicit FTPS | `localhost` | `2122` | `crane`  | `crane`  | `/`           |
| SCP only      | `localhost` | `2223` | `crane`  | `crane`  | `/home/crane` |

The SCP-only server (sshd without an SFTP subsystem) is opt-in: start it with
`docker compose --profile scp up -d --build --wait scp`, then run `bun run test:scp`.

With all four servers running, `bun run test:comparison` compares and copies folders between the
local disk, SFTP, SCP, FTP, and FTPS in every direction. See
[Directory comparison](docs/directory-comparison.md#tests). `bun run test:remote-files` checks that
browsing, rename, delete, and folder sizes behave the same on all four. See
[Remote file operations](docs/remote-files.md#tests).

The SSH host keys persist across container rebuilds, so Crane's trusted-host entry remains valid.
FTPS generates a self-signed certificate for `localhost` on first start and persists it in a Docker
volume, so its fingerprint remains stable across rebuilds. It is for local testing only. The FTP
server uses passive ports `30000-30031`, and the FTPS server uses `30100-30131`. Disable certificate
verification in the connection dialog's Options section when connecting to this local FTPS server,
and keep verification enabled for production servers.

Use `CRANE_TEST_SERVER_PORT`, `CRANE_TEST_FTP_PORT`, or `CRANE_TEST_FTPS_PORT` to override a
control port, and `CRANE_TEST_PASSWORD` to override the shared password. After the servers start,
verify login, listing, download, upload, and deletion over all three protocols:

```bash
bun run server:verify
```

To exercise Crane's own session, browsing, transfer, preview, folder-size, and mutation adapters
against all three servers, run `bun run server:verify:app`.

Run `bun run server:verify:network` to check actual upload and download throttling, latency, an
outage, and recovery in an isolated SFTP container. It uses a temporary local port and removes its
container afterward. The ordinary protocol and application checks use your active profile;
connection checks fail under `offline`, and adverse profiles can produce timeouts instead of
passing.

Stop and remove the servers with `bun run server:stop`. It also removes their images and their
host-key and certificate volumes, so the next `bun run server` rebuilds them and the servers present
new host keys.

### End-to-end transfer verification

With the local test servers running, `bun run server:verify:transfers` exercises the actual queue
over SFTP, FTP, and FTPS with application SHA-256 verification enabled before replacement, and
independently compares SHA-256 hashes after downloading. It also checks overwrites
and same-session remote copies with concurrency set to one. Set `CRANE_TEST_DISCONNECT=1` to also
force a real SSH disconnect in the SFTP test and check automatic recovery. It then runs the
restart-recovery scenarios in `test-server/transfer-recovery.test.ts`: a child process is quit or
killed mid-copy, and a new process with new sessions reviews and resumes the transfer, for uploads,
downloads, and server-to-server copies. `bun run test:scp` runs the same scenarios for SCP. Run them
alone with `CRANE_TEST_SERVERS=1 bun test test-server/transfer-recovery.test.ts`; it covers SFTP,
FTP, and FTPS unless `CRANE_RECOVERY_PROTOCOLS` lists others (for example `scp`, with the `scp`
profile running).

FTP/FTPS data streams that close prematurely during a server interruption use the same bounded
retry policy as other lost connections; staged writes preserve the existing destination until
the retry succeeds.

Use `CRANE_TEST_PROTOCOL=sftp` (or `ftp` or `ftps`) to select a protocol,
`CRANE_TEST_FILE_COUNT=2100` for a larger batch, and `CRANE_TEST_TRANSFER_TIMEOUT_MS=900000` when
deliberately using a slow network profile. The SFTP test includes a file larger than 16 MiB and an
injected interruption partway through it, then checks that the queue resumes at a confirmed offset.
Use `CRANE_TEST_LARGE_FILE=0` for a small smoke test on a deliberately slow link. Test artifacts
use unique temporary directories; the tests remove them when they exit normally.

`bun run bench:transfers` measures upload/download throughput for one large file and a batch of
small files, comparing the queue with the OpenSSH `sftp` client against the same server (it uses
`expect` to supply the password). Size it with `BENCH_SIZE_MB`, `BENCH_MANY_COUNT`, and
`BENCH_MANY_KB`; combine it with the container's `CRANE_TEST_NETWORK` profiles to see how each
side behaves under latency.

## Contributing

Bug reports and pull requests are welcome. Before you open a pull request (PR), make sure
`bun run lint`, `bun run typecheck`, and `bun run test:offline` pass. For UI changes, also build and
run `bun run test:ui:local`; see [UI regression coverage](docs/ui-regression.md) for other suites.
Add user-facing changes under `Unreleased` in [CHANGELOG.md](CHANGELOG.md), and when a pull request
implements a [roadmap](ROADMAP.md) item, move that item to `Implemented`.

## License

[Apache License 2.0](LICENSE).

## Acknowledgments

Inspired by [ForkLift 4](https://binarynights.com/) by BinaryNights. Built with Electron, React,
Tailwind CSS, shadcn/ui on Base UI, TanStack Virtual, `ssh2`, and `better-sqlite3`.
