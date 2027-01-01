import { basename, dirname, join, resolve } from "node:path";
import { isLinux, isWindows } from "@shared/platform/platform.utils";
import { linuxPackage } from "./linux-package";
import { parseVersion } from "@shared/version/version.utils";

/** The files a release can replace Crane with: one per system, and two on Linux. */
export type UpdatePackage = "dmg" | "exe" | "AppImage" | "deb";

/** What a release calls each file after the version, and how messages refer to it. */
const PACKAGES: Record<UpdatePackage, { suffix: string; kind: string }> = {
  dmg: { suffix: ".dmg", kind: "disk image" },
  exe: { suffix: "-setup.exe", kind: "installer" },
  AppImage: { suffix: ".AppImage", kind: "AppImage" },
  deb: { suffix: ".deb", kind: "package" },
};

/** The file this copy of Crane updates from, or null for a Linux copy no release file matches. */
export function updatePackage(): UpdatePackage | null {
  if (isLinux) return linuxPackage();
  return isWindows ? "exe" : "dmg";
}

/** How messages refer to that file. */
export function updateFileKind(pkg: UpdatePackage): string {
  return PACKAGES[pkg].kind;
}

/** Ceiling for a release download; a bigger response is treated as hostile. */
export const MAX_UPDATE_BYTES = 300 * 1024 * 1024;

/** How long the download may go without receiving a byte before it is aborted. */
export const UPDATE_DOWNLOAD_TIMEOUT_MS = 60_000;

const SHA256_HEX = /^[a-f0-9]{64}$/i;
const GITHUB_ASSET_HOSTS = new Set(["github.com", "www.github.com"]);

/**
 * Accept only a MAJOR.MINOR.PATCH version and return its canonical form. The
 * raw renderer string is never used to build a path or a URL.
 */
export function canonicalUpdateVersion(input: unknown): string {
  const parsed = typeof input === "string" ? parseVersion(input) : null;
  if (!parsed) throw new Error("This update has an invalid version");
  const { major, minor, patch } = parsed;
  if (![major, minor, patch].every(Number.isSafeInteger)) {
    throw new Error("This update has an invalid version");
  }
  return `${major}.${minor}.${patch}`;
}

export function updateAssetName(version: string, pkg: UpdatePackage): string {
  return `crane-${version}${PACKAGES[pkg].suffix}`;
}

/** Whether a release file is the one this copy of Crane updates from. */
export function isUpdateAsset(name: string, pkg = updatePackage()): boolean {
  return pkg !== null && name.endsWith(PACKAGES[pkg].suffix);
}

/**
 * Destination for `version` inside the Downloads directory. The canonical
 * version has no path separators, and the final path is re-checked, so a
 * renderer-supplied version can never escape the directory.
 */
export function updateDownloadPath(downloadsDir: string, version: string, pkg: UpdatePackage): string {
  const dir = resolve(downloadsDir);
  const name = updateAssetName(canonicalUpdateVersion(version), pkg);
  const dest = join(dir, name);
  if (dirname(dest) !== dir || basename(dest) !== name) {
    throw new Error("This update has an invalid destination");
  }
  return dest;
}

/** Normalize a GitHub asset `digest` (`sha256:<hex>`) or a bare hex digest. */
export function normalizeSha256(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digest = value
    .trim()
    .replace(/^sha256:/i, "")
    .toLowerCase();
  return SHA256_HEX.test(digest) ? digest : null;
}

/** Find the SHA-256 for `filename` in a `shasum -a 256` style checksums file. */
export function parseChecksums(text: string, filename: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2].trim() === filename) return match[1].toLowerCase();
  }
  return null;
}

/** Only the release asset's own GitHub HTTPS URL may be downloaded. */
export function validateAssetUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("This release has an invalid download URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("This release has an invalid download URL");
  }
  if (url.protocol !== "https:" || !GITHUB_ASSET_HOSTS.has(url.hostname)) {
    throw new Error("This release has an untrusted download URL");
  }
  return url.toString();
}
