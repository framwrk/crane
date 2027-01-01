import {
  MAX_UPDATE_BYTES,
  UPDATE_DOWNLOAD_TIMEOUT_MS,
  type UpdatePackage,
  canonicalUpdateVersion,
  isUpdateAsset,
  normalizeSha256,
  parseChecksums,
  updateDownloadPath,
  validateAssetUrl,
} from "../src/main/services/update-download.utils";
import { UPDATE_ERROR_CODES, type UpdateDownloadState, type UpdateInfo } from "../src/shared/update/update.types";
import { afterAll, afterEach, beforeAll, beforeEach, expect, jest, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

const home = mkdtempSync(join(tmpdir(), "crane-update-"));
const downloads = join(home, "Downloads");
const version = "9.9.9";
const filename = `crane-${version}.dmg`;
const dest = join(downloads, filename);
const part = `${dest}.part`;
const image = Buffer.from("test disk image");
const checksum = createHash("sha256").update(image).digest("hex");
const otherChecksum = createHash("sha256").update("something else").digest("hex");

const apiUrl = `https://api.github.com/repos/framwrk/crane/releases/tags/v${version}`;
const dmgUrl = `https://github.com/framwrk/crane/releases/download/v${version}/${filename}`;
const checksumsUrl = `https://github.com/framwrk/crane/releases/download/v${version}/checksums.txt`;

const info: UpdateInfo = {
  version,
  url: "https://github.com/framwrk/crane/releases/tag/v9.9.9",
  prerelease: false,
  downloadUrl: dmgUrl,
  notes: null,
};

type FetchHandler = (url: string) => Response | Promise<Response>;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function releaseResponse(
  options: { digest?: string | null; assetName?: string; assetUrl?: string; checksums?: string } = {},
): Response {
  const asset: Record<string, unknown> = {
    name: options.assetName ?? filename,
    browser_download_url: options.assetUrl ?? dmgUrl,
  };
  if (options.digest !== null) asset.digest = options.digest ?? `sha256:${checksum}`;
  const assets: Array<Record<string, unknown>> = [asset];
  if (options.checksums !== undefined) {
    assets.push({ name: "checksums.txt", browser_download_url: checksumsUrl, digest: null });
  }
  return jsonResponse({ tag_name: `v${version}`, draft: false, assets });
}

function imageResponse(): Response {
  return new Response(image, { headers: { "content-length": String(image.length) } });
}

const defaultHandler: FetchHandler = (url) => {
  if (url === apiUrl) return releaseResponse();
  if (url === dmgUrl) return imageResponse();
  throw new Error(`unexpected fetch ${url}`);
};

const realFetch = globalThis.fetch;
let fetchCalls: string[] = [];
let handler: FetchHandler = defaultHandler;

globalThis.fetch = ((input: RequestInfo | URL) => {
  const url = String(input);
  fetchCalls.push(url);
  return handler(url);
}) as typeof fetch;

let quitCalls = 0;
let states: UpdateDownloadState[] = [];
let openPathCalls: string[] = [];
let openPath: (path: string) => Promise<string> = async () => "";
let downloadUpdate: (info: UpdateInfo) => Promise<string>;
let installUpdate: (version: unknown) => Promise<void>;

mock.module("node:os", () => ({ homedir: () => home }));
mock.module("electron", () => ({
  app: { getPath: () => home },
  dialog: {},
  shell: {
    openPath: (path: string) => {
      openPathCalls.push(path);
      return openPath(path);
    },
  },
}));
mock.module("../src/main/services/logger", () => ({ log: () => {} }));
mock.module("../src/main/utils/broadcast", () => ({
  broadcast: (_channel: string, state: UpdateDownloadState) => states.push(state),
}));

beforeAll(async () => {
  mkdirSync(downloads, { recursive: true });
  const downloader = await import("../src/main/services/update-downloader");
  // The disk image on every system; the update-install-*-check.ts files cover the ones that start after Crane quits.
  downloadUpdate = (update) => downloader.downloadUpdate(update, "dmg");
  installUpdate = (input) => downloader.installUpdate(input, "dmg");
  // What Crane does with it is covered by close-and-quit.test.ts.
  downloader.onInstallerOpen(() => {
    quitCalls += 1;
  });
});

beforeEach(() => {
  quitCalls = 0;
  states = [];
  fetchCalls = [];
  openPathCalls = [];
  handler = defaultHandler;
  openPath = async () => "";
  rmSync(dest, { recursive: true, force: true });
  rmSync(part, { recursive: true, force: true });
  writeFileSync(dest, image);
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
  mock.restore();
});

async function rejection(promise: Promise<unknown>): Promise<NodeJS.ErrnoException> {
  let error: NodeJS.ErrnoException | null = null;
  try {
    await promise;
  } catch (err) {
    error = err as NodeJS.ErrnoException;
  }
  expect(error).not.toBeNull();
  return error!;
}

async function primeVerified(): Promise<void> {
  await downloadUpdate(info);
  expect(states.at(-1)?.status).toBe("done");
}

test("install without a verified record reports download required", async () => {
  const error = await rejection(installUpdate(version));
  expect(error.code).toBe(UPDATE_ERROR_CODES.downloadRequired);
  expect(openPathCalls).toEqual([]);
});

test("a successful download stops at ready without opening", async () => {
  await downloadUpdate(info);
  expect(states.map((state) => state.status)).toEqual(["done"]);
  expect(openPathCalls).toEqual([]);
  jest.advanceTimersByTime(1_000);
  expect(quitCalls).toBe(0);
});

test("install rejects a different version as download required", async () => {
  await primeVerified();
  const error = await rejection(installUpdate("9.9.8"));
  expect(error.code).toBe(UPDATE_ERROR_CODES.downloadRequired);
  expect(openPathCalls).toEqual([]);
});

test("a missing verified file reports download required", async () => {
  await primeVerified();
  rmSync(dest, { force: true });
  const error = await rejection(installUpdate(version));
  expect(error.code).toBe(UPDATE_ERROR_CODES.downloadRequired);
  expect(openPathCalls).toEqual([]);
  expect(quitCalls).toBe(0);
});

test("a file changed after download reports download required", async () => {
  await primeVerified();
  writeFileSync(dest, "tampered");
  const error = await rejection(installUpdate(version));
  expect(error.code).toBe(UPDATE_ERROR_CODES.downloadRequired);
  expect(openPathCalls).toEqual([]);
  expect(quitCalls).toBe(0);
});

test("a verified path that becomes a directory reports download required", async () => {
  await primeVerified();
  rmSync(dest, { force: true });
  mkdirSync(dest);
  const error = await rejection(installUpdate(version));
  expect(error.code).toBe(UPDATE_ERROR_CODES.downloadRequired);
  expect(error.message).toContain("can't be read");
  expect(openPathCalls).toEqual([]);
  expect(quitCalls).toBe(0);
});

test("an install open failure keeps Crane running and is retryable", async () => {
  await primeVerified();
  openPath = async () => "simulated failure";
  const error = await rejection(installUpdate(version));
  expect(error.code).toBeUndefined();
  expect(error.message).toContain("Could not open the disk image: simulated failure");
  jest.advanceTimersByTime(1_000);
  expect(quitCalls).toBe(0);
  expect(openPathCalls).toEqual([dest]);
});

test("a rejected install open keeps Crane running", async () => {
  await primeVerified();
  openPath = async () => {
    throw new Error("launch services unavailable");
  };
  const error = await rejection(installUpdate(version));
  expect(error.message).toContain("Could not open the disk image: launch services unavailable");
  jest.advanceTimersByTime(1_000);
  expect(quitCalls).toBe(0);
});

test("an install open that never completes times out without quitting", async () => {
  await primeVerified();
  let finishOpen!: (failure: string) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  openPath = () =>
    new Promise((resolve) => {
      finishOpen = resolve;
      markStarted();
    });

  const pending = installUpdate(version);
  await started;
  jest.advanceTimersByTime(10_000);
  const error = await rejection(pending);
  expect(error.message).toContain("took too long to open");
  expect(quitCalls).toBe(0);

  finishOpen("");
  await Promise.resolve();
  jest.advanceTimersByTime(1_000);
  expect(quitCalls).toBe(0);
});

test("concurrent installs open once and block a new download", async () => {
  await primeVerified();
  let finishOpen!: (failure: string) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  openPath = () =>
    new Promise((resolve) => {
      finishOpen = resolve;
      markStarted();
    });

  const first = installUpdate(version);
  await started;
  const second = await rejection(installUpdate(version));
  expect(second.code).toBe(UPDATE_ERROR_CODES.busy);
  const download = await rejection(downloadUpdate(info));
  expect(download.code).toBe(UPDATE_ERROR_CODES.busy);
  expect(openPathCalls).toHaveLength(1);

  finishOpen("simulated failure");
  const firstError = await rejection(first);
  expect(firstError.message).toContain("simulated failure");
  expect(quitCalls).toBe(0);
});

test("overlapping downloads join the same version and reject a different one", async () => {
  rmSync(dest, { force: true });
  let releaseImage!: () => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse();
    if (url === dmgUrl) {
      markStarted();
      return gate.then(() => imageResponse());
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const first = downloadUpdate(info);
  await started;
  expect(downloadUpdate(info)).toBe(first);
  const error = await rejection(downloadUpdate({ ...info, version: "9.9.8" }));
  expect(error.code).toBe(UPDATE_ERROR_CODES.busy);

  releaseImage();
  await first;
  expect(states.at(-1)?.status).toBe("done");
  expect(openPathCalls).toEqual([]);
});

test("canonicalUpdateVersion accepts only MAJOR.MINOR.PATCH", () => {
  expect(canonicalUpdateVersion("9.9.9")).toBe("9.9.9");
  expect(canonicalUpdateVersion("v9.9.9")).toBe("9.9.9");
  expect(canonicalUpdateVersion(" 09.009.0009 ")).toBe("9.9.9");
  for (const bad of ["", "9.9", "9.9.9.9", "9.9.9-beta", "../9.9.9", "9.9.9/../evil", 99, null, undefined]) {
    expect(() => canonicalUpdateVersion(bad)).toThrow("invalid version");
  }
});

test("a traversal version cannot produce a path outside Downloads", () => {
  expect(() => updateDownloadPath(downloads, "../../../evil", "dmg")).toThrow("invalid version");
  expect(() => updateDownloadPath(downloads, `${version}/../../evil`, "dmg")).toThrow("invalid version");
  expect(updateDownloadPath(downloads, version, "dmg")).toBe(dest);
  expect(existsSync(join(home, "evil.dmg"))).toBe(false);
  expect(existsSync(join(downloads, "..", "evil.dmg"))).toBe(false);
});

test("a renderer-supplied traversal version is rejected before any request", async () => {
  await expect(downloadUpdate({ ...info, version: "../../../evil" })).rejects.toThrow("invalid version");
  expect(fetchCalls).toEqual([]);
  expect(openPathCalls).toEqual([]);
  expect(states).toEqual([]);
});

test("checksum helpers accept only SHA-256 digests", () => {
  expect(normalizeSha256(`sha256:${checksum}`)).toBe(checksum);
  expect(normalizeSha256(checksum.toUpperCase())).toBe(checksum);
  expect(normalizeSha256("sha256:not-a-digest")).toBeNull();
  expect(normalizeSha256(null)).toBeNull();
  expect(parseChecksums(`${checksum}  ${filename}\n`, filename)).toBe(checksum);
  expect(parseChecksums(`${checksum} *${filename}\n`, filename)).toBe(checksum);
  expect(parseChecksums(`${checksum}  other.dmg\n`, filename)).toBeNull();
});

test("asset URLs must be GitHub HTTPS URLs", () => {
  expect(validateAssetUrl(dmgUrl)).toBe(dmgUrl);
  for (const bad of ["http://github.com/crane.dmg", "https://evil.test/crane.dmg", "file:///tmp/crane.dmg", null]) {
    expect(() => validateAssetUrl(bad)).toThrow("download URL");
  }
});

test("a verified existing disk image is not downloaded again", async () => {
  await downloadUpdate(info);
  expect(fetchCalls).toEqual([apiUrl]);
  expect(openPathCalls).toEqual([]);
});

test("a corrupt existing disk image is re-downloaded and verified", async () => {
  writeFileSync(dest, "corrupt");
  await downloadUpdate(info);
  expect(fetchCalls).toContain(dmgUrl);
  expect(readFileSync(dest)).toEqual(image);
  expect(openPathCalls).toEqual([]);
});

test("an existing directory at the download path fails with a recovery message", async () => {
  rmSync(dest, { force: true });
  mkdirSync(dest);
  const error = await rejection(downloadUpdate(info));
  expect(error.code).toBeUndefined();
  expect(error.message).toContain("can't be read");
  expect(error.message).toContain("Remove it and try again");
  expect(fetchCalls).toEqual([apiUrl]);
  expect(states.at(-1)?.status).toBe("error");
});

test("a checksum mismatch is discarded without mounting", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ digest: `sha256:${otherChecksum}` });
    if (url === dmgUrl) return imageResponse();
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("checksum");
  expect(openPathCalls).toEqual([]);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(part)).toBe(false);
  expect(states.at(-1)?.status).toBe("error");
});

test("a checksum mismatch leaves an existing disk image untouched", async () => {
  const stale = Buffer.from("stale disk image");
  writeFileSync(dest, stale);
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ digest: `sha256:${otherChecksum}` });
    if (url === dmgUrl) return imageResponse();
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("checksum");
  expect(readFileSync(dest)).toEqual(stale);
  expect(openPathCalls).toEqual([]);
  expect(existsSync(part)).toBe(false);
});

test("an oversized response fails without writing a disk image", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse();
    if (url === dmgUrl) {
      return new Response(image, { headers: { "content-length": String(MAX_UPDATE_BYTES + 1) } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("larger than expected");
  expect(openPathCalls).toEqual([]);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(part)).toBe(false);
});

test("an incomplete response fails without mounting", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse();
    if (url === dmgUrl) {
      return new Response(image, { headers: { "content-length": String(image.length + 1) } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("incomplete");
  expect(openPathCalls).toEqual([]);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(part)).toBe(false);
});

test("a stalled download times out and aborts", async () => {
  rmSync(dest, { force: true });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse();
    if (url === dmgUrl) {
      return new Response(
        new ReadableStream<Uint8Array>({
          pull() {
            markStarted();
            return new Promise(() => {});
          },
        }),
      );
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  const pending = downloadUpdate(info);
  await started;
  jest.advanceTimersByTime(UPDATE_DOWNLOAD_TIMEOUT_MS);
  await expect(pending).rejects.toThrow("timed out");
  expect(openPathCalls).toEqual([]);
  expect(existsSync(dest)).toBe(false);
  expect(existsSync(part)).toBe(false);
});

test("falls back to checksums.txt when the asset has no digest", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ digest: null, checksums: `${checksum}  ${filename}\n` });
    if (url === checksumsUrl) return new Response(`${checksum}  ${filename}\n`);
    if (url === dmgUrl) return imageResponse();
    throw new Error(`unexpected fetch ${url}`);
  };

  await downloadUpdate(info);
  expect(fetchCalls).toContain(checksumsUrl);
  expect(readFileSync(dest)).toEqual(image);
  expect(openPathCalls).toEqual([]);
});

test("refuses to download when the release publishes no checksum", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ digest: null });
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("no checksum");
  expect(fetchCalls).toEqual([apiUrl]);
  expect(openPathCalls).toEqual([]);
});

test("refuses an asset URL outside GitHub", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ assetUrl: "https://evil.test/crane-9.9.9.dmg" });
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow("untrusted download URL");
  expect(fetchCalls).toEqual([apiUrl]);
  expect(openPathCalls).toEqual([]);
});

test("refuses a release without the expected asset name", async () => {
  rmSync(dest, { force: true });
  handler = (url) => {
    if (url === apiUrl) return releaseResponse({ assetName: "crane-other.dmg" });
    throw new Error(`unexpected fetch ${url}`);
  };

  await expect(downloadUpdate(info)).rejects.toThrow(`has no ${filename} asset`);
  expect(openPathCalls).toEqual([]);
});

test("install opens the verified image once and holds the reservation until quit", async () => {
  await primeVerified();
  let finishOpen!: (failure: string) => void;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  openPath = () =>
    new Promise((resolve) => {
      finishOpen = resolve;
      markStarted();
    });

  const pending = installUpdate(version);
  await started;
  const busy = await rejection(downloadUpdate(info));
  expect(busy.code).toBe(UPDATE_ERROR_CODES.busy);
  expect(openPathCalls).toEqual([dest]);

  finishOpen("");
  await pending;
  expect(quitCalls).toBe(0);
  jest.advanceTimersByTime(250);
  expect(quitCalls).toBe(1);
});

test("each system picks its own file out of a release", () => {
  const assets = [filename, "setup.exe", "setup.exe.blockmap", "AppImage", "deb"].map((name) =>
    name === filename ? name : `crane-${version}${name.startsWith("setup") ? "-" : "."}${name}`,
  );
  const picked = (pkg: UpdatePackage | null): string[] => assets.filter((name) => isUpdateAsset(name, pkg));
  expect(picked("dmg")).toEqual([filename]);
  expect(picked("exe")).toEqual([`crane-${version}-setup.exe`]);
  expect(picked("AppImage")).toEqual([`crane-${version}.AppImage`]);
  expect(picked("deb")).toEqual([`crane-${version}.deb`]);
  expect(picked(null)).toEqual([]);
});

// Installing holds its reservation until Crane quits, so each of these needs its own process.
function runCheck(script: string): void {
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, script)], { stdout: "pipe", stderr: "pipe" });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
}

test("Windows quits first, then starts the verified installer once, and says so if it can't", () => {
  runCheck("update-install-windows-check.ts");
});

test.skipIf(process.platform === "win32")("an AppImage replaces itself, then starts again once Crane has quit", () => {
  runCheck("update-install-appimage-check.ts");
});
