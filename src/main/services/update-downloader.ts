/**
 * In-app update download: streams the release file into Downloads and verifies
 * its SHA-256. Downloading never opens the file or quits; `installUpdate` does
 * that with the already-verified file. On macOS it opens the disk image and then
 * quits, so the user reaches the drag-to-Applications window only after the
 * explicit apply step. On Windows it quits first: the installer force-closes a
 * Crane that is still running, which would cut its cleanup short.
 *
 * The renderer is not trusted: it supplies a version only, and main derives the
 * release, the destination, and the expected SHA-256 itself.
 */
import {
  MAX_UPDATE_BYTES,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  canonicalUpdateVersion,
  updateDownloadPath,
  updateFileKind,
} from "./update-download.utils";
import { Readable, Transform } from "node:stream";
import {
  UPDATE_ERROR_CODES,
  type UpdateDownloadState,
  type UpdateErrorCode,
  type UpdateInfo,
} from "@shared/update/update.types";
import { type UpdateRelease, resolveUpdateRelease } from "./update-release";
import { access, rename, rm } from "node:fs/promises";
import { app, dialog, shell } from "electron";
import { createReadStream, createWriteStream } from "node:fs";
import { dirname, join } from "node:path";
import type { ReadableStream as NodeWebReadableStream } from "node:stream/web";
import { broadcast } from "../utils/broadcast";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { ipcContract } from "@shared/ipc/ipc-contract";
import { isWindows } from "@shared/platform/platform.utils";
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

/** The verified Windows installer to start once Crane has finished quitting. */
let pendingInstaller: string | null = null;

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
export function downloadUpdate(info: UpdateInfo, windows = isWindows): Promise<string> {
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
  const promise = run(info, windows).finally(() => {
    active = null;
  });
  active = { version, promise };
  return promise;
}

/**
 * Mount the disk image in Finder and report it so Crane quits, but only once
 * the open request succeeds. `shell.openPath` resolves with an error string instead of
 * rejecting, so an empty string is the only success. A request that fails,
 * rejects, or never settles leaves Crane running: quitting there would strand
 * the user without a window to retry from, so the failure is surfaced instead.
 */
async function openDiskImage(dest: string): Promise<void> {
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
    throw new Error("The disk image took too long to open — Crane is still running.");
  }
  if ("error" in result) throw new Error(`Could not open the disk image: ${result.error}`);
  if (result.failure) throw new Error(`Could not open the disk image: ${result.failure}`);

  quitForInstaller();
}

function quitForInstaller(): void {
  setTimeout(() => {
    for (const listener of installerOpenListeners) listener();
  }, QUIT_DELAY_MS);
}

/**
 * Start the Windows installer, if an update is waiting for it. Runs as Crane's
 * last step, so failing leaves no window to retry from: say where the file is.
 */
export function launchPendingInstaller(start: typeof spawn = spawn): void {
  const installer = pendingInstaller;
  pendingInstaller = null;
  if (!installer) return;
  const failed = (reason: string): void => {
    log("update failed", `installer didn't start: ${reason}`);
    dialog.showErrorBox("The update didn’t start", `Open the installer yourself to finish updating Crane:\n${installer}`);
  };
  try {
    const child = start(installer, ["--updated"], { cwd: dirname(installer), detached: true, stdio: "ignore" });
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

async function run(info: UpdateInfo, windows: boolean): Promise<string> {
  let version = "";
  let part: string | null = null;

  try {
    version = canonicalUpdateVersion(info?.version);
    const dest = updateDownloadPath(windows ? app.getPath("downloads") : join(homedir(), "Downloads"), version, windows);
    part = `${dest}.part`;

    const release = await resolveUpdateRelease(version, windows);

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
      log("update download", `existing ${updateFileKind(windows)} failed verification; downloading again`);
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
export async function installUpdate(versionInput: unknown, windows = isWindows): Promise<void> {
  const version = canonicalUpdateVersion(versionInput);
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
    if (windows) {
      pendingInstaller = record.path;
      quitForInstaller();
    } else {
      await openDiskImage(record.path);
    }
    // Keep the reservation through the quit grace period. On failure, release.
    handedOff = true;
  } finally {
    if (!handedOff) installing = false;
  }
}
