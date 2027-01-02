# Security Policy

## Reporting a Vulnerability

Please do not open public GitHub issues for suspected security vulnerabilities.

Report security issues privately through GitHub Security Advisories at:
https://github.com/framwrk/crane/security/advisories/new

Include as much detail as possible: affected Crane version, operating system and version, steps to reproduce, and any relevant redacted excerpts from `crane.log`. We will acknowledge receipt and coordinate a fix before public disclosure.

## Supported Versions

Only the latest release on `main` receives security fixes during the `0.x` beta.

## Threat Model

- **Credentials and secrets:** Saved passwords, passphrases, and cloud access keys are encrypted at rest via Electron's `safeStorage` (backed by the macOS Keychain, DPAPI on Windows, or the desktop's keyring on Linux) and stored under `~/Library/Application Support/Crane/secrets/` (`%APPDATA%\Crane\secrets\` on Windows, `~/.config/Crane/secrets/` on Linux). Without a keyring on Linux, Crane saves no secrets. Private SSH keys stay on disk where the user places them and are read only in the main process.
- **Host keys and TLS certificates:** SSH/SFTP/SCP host keys are stored per `(host, port, key_type)` in `crane.db` and verified on first use (TOFU); fingerprint changes prompt before connecting. FTPS, WebDAV, and S3 use TLS verification by default unless the user explicitly opts out for a self-signed server.
- **Renderer isolation:** The renderer runs sandboxed with `contextIsolation: true`, `nodeIntegration: false`, navigation guards, and an explicit IPC preload bridge. The Linux AppImage is an exception where the system blocks unprivileged user namespaces, as Ubuntu 24.04 and later do: it then starts with `--no-sandbox`, so the other measures apply but the process sandbox does not. The `.deb` installs an AppArmor profile and stays sandboxed.
- **Update channel:** Update checks query GitHub Releases over HTTPS with bounded timeouts. Downloaded DMG, installer, AppImage, and `.deb` assets are verified against published SHA-256 checksums before they are opened or replace anything. Beta builds are currently ad-hoc signed rather than Developer ID notarized on macOS, and unsigned on Windows and Linux.
