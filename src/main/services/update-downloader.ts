/**
 * In-app update download: streams the release file into Downloads and verifies
 * its SHA-256. Downloading never opens the file or quits; `installUpdate` does
 * that with the already-verified file. On macOS it opens the disk image and then
 * quits, so the user reaches the drag-to-Applications window only after the
 * explicit apply step; a Linux .deb opens in the software installer the same
 * way. On Windows it quits first: the installer force-closes a Crane that is
 * still running, which would cut its cleanup short. An AppImage replaces its own
 * file, then quits and starts again.
 *
 * The renderer is not trusted: it supplies a version only, and main derives the
 * release, the destination, and the expected SHA-256 itself.
 */
import {
  MAX_UPDATE_BYTES,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  type UpdatePackage,
  canonicalUpdateVersion,
  updateDownloadPath,
  updateFileKind,
  updatePackage,
} from "./update-download.utils";
import { Readable, Transform } from "node:stream";
import {
  UPDATE_ERROR_CODES,
  type UpdateDownloadState,
  type UpdateErrorCode,
  type UpdateInfo,
} from "@shared/update/update.types";
import { type UpdateRelease, resolveUpdateRelease } from "./update-release";
import { access, chmod, copyFile, rename, rm } from "node:fs/promises";
import { app, dialog, shell } from "electron";
import { appImagePath, systemEnv } from "./linux-package";
import { createReadStream, createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { broadcast } from "../utils/broadcast";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { log } from "./logger";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";

const BROADCAST_INTERVAL_MS = 100;

const QUIT_DELAY_MS = 250;

const OPEN_TIMEOUT_MS = 10_000;

let active: { version: string; promise: Promise<string> } | null = null;
let installing = false;
const installerOpenListeners = new Set<() => void>();

/** The last download that passed verification and can be opened by install. */
let verified: { version: string; path: string; checksum: string } | null = null;

/** What to start once Crane has finished quitting: the verified Windows installer, or the updated AppImage. */
let pendingLaunch: { path: string; pkg: "exe" | "AppImage" } | null = null;

/** Called once Crane has to quit to be replaced. */
export function onInstallerOpen(listener: () => void): () => void {
  installerOpenListeners.add(listener);
  return () => installerOpenListeners.delete(listener);
}

function updateError(code: UpdateErrorCode, message: string): Error {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function emit(state: UpdateDownloadState): void {
  broadcast(ipcContract.app.onUpdateDownloadState, state);
}

/**
 * Download and verify the file for `info.version`; resolves with the final path
 * but does not open it. The same version joins the in-flight download; a
 * different version is rejected while it runs.
 */
export function downloadUpdate(info: UpdateInfo, pkg = updatePackage()): Promise<string> {
  if (!pkg) return Promise.reject(new Error("This copy of Crane can't update itself. Get the update from the release page."));
  let version: string;
  try {
    version = canonicalUpdateVersion(info?.version);
  } catch (err) {
    return Promise.reject(err);
  }
  if (installing) {
    return Promise.reject(updateError(UPDATE_ERROR_CODES.busy, "Crane is opening the installer. Try again after it restarts."));
  }
  if (active) {
    if (active.version === version) return active.promise;
    return Promise.reject(
      updateError(
        UPDATE_ERROR_CODES.busy,
        `Crane ${active.version} is already downloading. Wait for it to finish before trying ${version}.`,
      ),
    );
  }
  const promise = run(info, pkg).finally(() => {
    active = null;
  });
  active = { version, promise };
  return promise;
}

/**
 * Open the disk image in Finder, or the .deb in the software installer, and
 * report it so Crane quits, but only once the open request succeeds.
 * `shell.openPath` resolves with an error string instead of rejecting, so an
 * empty string is the only success. A request that fails, rejects, or never
 * settles leaves Crane running: quitting there would strand the user without a
 * window to retry from, so the failure is surfaced instead.
 */
async function openPackage(dest: string, pkg: UpdatePackage): Promise<void> {
  const kind = updateFileKind(pkg);
  const opening = shell.openPath(dest).then(
    (failure) => ({ failure }),
    (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
  );
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), OPEN_TIMEOUT_MS);
  });

  let result: { failure: string } | { error: string } | "timeout";
  try {
    result = await Promise.race([opening, timedOut]);
  } finally {
    clearTimeout(timer);
  }

  if (result === "timeout") {
    throw new Error(`The ${kind} took too long to open — Crane is still running.`);
  }
  if ("error" in result) throw new Error(`Could not open the ${kind}: ${result.error}`);
  if (result.failure) throw new Error(`Could not open the ${kind}: ${result.failure}`);

  quitForInstaller();
}

/**
 * Put the verified AppImage in the place of the one Crane runs from, keeping its
 * name so launchers and agents still find it. The running copy keeps its old
 * file open, and the rename means a failure leaves a working AppImage.
 */
async function replaceAppImage(record: { path: string; checksum: string }): Promise<string> {
  const current = appImagePath();
  if (!current) throw new Error("Crane isn't running from an AppImage");
  const next = `${current}.update`;
  try {
    await copyFile(record.path, next);
    if ((await sha256File(next)) !== record.checksum) throw new Error("the copy doesn't match the download");
    await chmod(next, 0o755);
    await rename(next, current);
  } catch (err) {
    await rm(next, { force: true }).catch(() => {});
    throw new Error(`Could not replace ${current}: ${(err as Error).message}`);
  }
  return current;
}

function quitForInstaller(): void {
  setTimeout(() => {
    for (const listener of installerOpenListeners) listener();
  }, QUIT_DELAY_MS);
}

/** Waits up to 30 seconds for the process in $1 to end, then starts the program in $2. */
const START_AFTER_EXIT = 'n=0; while kill -0 "$1" 2>/dev/null && [ $n -lt 300 ]; do sleep 0.1; n=$((n+1)); done; exec "$2"';

/**
 * Start the Windows installer or the updated AppImage, if an update is waiting.
 * Runs as Crane's last step, so failing leaves no window to retry from: say
 * where the file is.
 */
export function launchPendingInstaller(start: typeof spawn = spawn): void {
  const launch = pendingLaunch;
  pendingLaunch = null;
  if (!launch) return;
  const { path, pkg } = launch;
  const failed = (reason: string): void => {
    log("update failed", `${updateFileKind(pkg)} didn't start: ${reason}`);
    if (pkg === "AppImage") dialog.showErrorBox("Crane didn’t restart", `Crane is updated. Open it yourself:\n${path}`);
    else dialog.showErrorBox("The update didn’t start", `Open the installer yourself to finish updating Crane:\n${path}`);
  };
  try {
    // A new Crane that starts while this one is still closing would hand over to it and exit.
    const child =
      pkg === "AppImage"
        ? start("/bin/sh", ["-c", START_AFTER_EXIT, "sh", String(process.pid), path], {
            cwd: homedir(),
            detached: true,
            stdio: "ignore",
            env: systemEnv(),
          })
        : start(path, ["--updated"], { cwd: dirname(path), detached: true, stdio: "ignore" });
    child.on("error", () => {});
    // Without a process id the start already failed, and its error event may come after Crane exits.
    if (child.pid === undefined) failed("no process was created");
    child.unref();
  } catch (err) {
    failed((err as Error).message);
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function downloadVerified(
  release: UpdateRelease,
  part: string,
  version: string,
): Promise<{ received: number; total: number }> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;

  const armTimeout = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, UPDATE_DOWNLOAD_TIMEOUT_MS);
  };

  try {
    armTimeout();
    const res = await fetch(release.downloadUrl, {
      headers: { "User-Agent": "crane-update-download" },
      signal: controller.signal,
    });
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`);

    const declared = Number(res.headers.get("content-length") ?? 0);
    const total = Number.isFinite(declared) && declared > 0 ? declared : 0;
    if (total > MAX_UPDATE_BYTES) throw new Error("The update download is larger than expected");

    let received = 0;
    let lastEmit = 0;

    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        if (received > MAX_UPDATE_BYTES) {
          cb(new Error("The update download is larger than expected"));
          return;
        }
        armTimeout();
        const now = Date.now();
        if (now - lastEmit >= BROADCAST_INTERVAL_MS) {
          lastEmit = now;
          emit({ status: "downloading", version, receivedBytes: received, totalBytes: total });
        }
        cb(null, chunk);
      },
    });

    const source = Readable.fromWeb(res.body as NodeWebReadableStream);
    await pipeline(source, counter, createWriteStream(part), { signal: controller.signal });
    if (total > 0 && received !== total) throw new Error("The update download was incomplete");
    if ((await sha256File(part)) !== release.checksum) {
      throw new Error("The downloaded update failed its checksum and was discarded");
    }
    return { received, total };
  } catch (err) {
    if (timedOut) throw new Error("The update download timed out");
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function run(info: UpdateInfo, pkg: UpdatePackage): Promise<string> {
  let version = "";
  let part: string | null = null;

  try {
    version = canonicalUpdateVersion(info?.version);
    const dest = updateDownloadPath(pkg === "dmg" ? join(homedir(), "Downloads") : app.getPath("downloads"), version, pkg);
    part = `${dest}.part`;

    const release = await resolveUpdateRelease(version, pkg);

    if (await exists(dest)) {
      let existingChecksum: string;
      try {
        existingChecksum = await sha256File(dest);
      } catch {
        throw new Error(`The existing download at ${dest} can't be read. Remove it and try again.`);
      }
      if (existingChecksum === release.checksum) {
        verified = { version, path: dest, checksum: release.checksum };
        emit({ status: "done", version, receivedBytes: 0, totalBytes: 0, path: dest });
        return dest;
      }
      log("update download", `existing ${updateFileKind(pkg)} failed verification; downloading again`);
    }

    emit({ status: "downloading", version, receivedBytes: 0, totalBytes: 0 });
    const { received, total } = await downloadVerified(release, part, version);
    await rename(part, dest);
    verified = { version, path: dest, checksum: release.checksum };
    emit({ status: "done", version, receivedBytes: received, totalBytes: total, path: dest });
    return dest;
  } catch (err) {
    if (part) await rm(part, { force: true }).catch(() => {});
    emit({
      status: "error",
      version,
      receivedBytes: 0,
      totalBytes: 0,
      error: (err as Error).message,
    });
    log("update failed", (err as Error).message);
    throw err;
  }
}

/**
 * Hand an already-verified download to the system and quit to be replaced. The
 * renderer supplies only the version; the path and checksum come from the
 * verified record. The file is re-hashed here so tampering between download and
 * apply cannot reach the system.
 */
export async function installUpdate(versionInput: unknown, pkg = updatePackage()): Promise<void> {
  const version = canonicalUpdateVersion(versionInput);
  if (!pkg) throw new Error("This copy of Crane can't update itself");
  if (active) throw updateError(UPDATE_ERROR_CODES.busy, "An update download is still running");
  if (installing) throw updateError(UPDATE_ERROR_CODES.busy, "The installer is already opening");

  // Reserve before the first await so two calls cannot both pass the guard.
  installing = true;
  let handedOff = false;
  try {
    const record = verified;
    if (!record || record.version !== version) {
      throw updateError(UPDATE_ERROR_CODES.downloadRequired, "Download the update first");
    }
    let currentChecksum: string;
    try {
      if (!(await exists(record.path))) {
        throw updateError(UPDATE_ERROR_CODES.downloadRequired, "The downloaded update is missing. Download it again.");
      }
      currentChecksum = await sha256File(record.path);
    } catch (err) {
      verified = null;
      if ((err as NodeJS.ErrnoException).code === UPDATE_ERROR_CODES.downloadRequired) throw err;
      throw updateError(
        UPDATE_ERROR_CODES.downloadRequired,
        "The downloaded update can't be read. Remove it and download it again.",
      );
    }
    if (currentChecksum !== record.checksum) {
      verified = null;
      throw updateError(
        UPDATE_ERROR_CODES.downloadRequired,
        "The downloaded update changed after verification. Download it again.",
      );
    }
    // Accepted gap: openPath takes a path, so a same-user process could swap the
    // file between this hash and the open; such a process can already write here.
    if (pkg === "exe") {
      pendingLaunch = { path: record.path, pkg };
      quitForInstaller();
    } else if (pkg === "AppImage") {
      pendingLaunch = { path: await replaceAppImage(record), pkg };
      quitForInstaller();
    } else {
      await openPackage(record.path, pkg);
    }
    // Keep the reservation through the quit grace period. On failure, release.
    handedOff = true;
  } finally {
    if (!handedOff) installing = false;
  }
}
