import { compareVersions, parseVersion } from "@shared/version/version.utils";
import type { UpdateInfo } from "@shared/update/update.types";
import { app } from "electron";
import { getPreferences } from "./prefs-store";
import { isUpdateAsset } from "./update-download.utils";
import { log } from "./logger";

const REPO = "framwrk/crane";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 15_000;
const MAX_NOTES_LENGTH = 20_000;

interface FakeUpdateCheck {
  result: "current" | "available" | "failed";
  delayMs: number;
}

/**
 * Test-only seam for the UI suites: CRANE_TEST_UPDATE_FAKE as
 * {"result":"current","delayMs":5000} replaces the GitHub request with a
 * deterministic delayed answer. "available" carries downloadUrl null, so a UI test
 * must not click the Download state (it would open the release page).
 * Packaged apps never honour the variable: an inherited value there would
 * bypass GitHub, hiding or inventing real updates.
 */
function fakeUpdateCheck(): FakeUpdateCheck | null {
  if (app.isPackaged) return null;
  const raw = process.env["CRANE_TEST_UPDATE_FAKE"];
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<FakeUpdateCheck>;
    if (parsed.result === "current" || parsed.result === "available" || parsed.result === "failed") {
      return { result: parsed.result, delayMs: Math.max(0, Number(parsed.delayMs) || 0) };
    }
  } catch {
    // Malformed value: fall through to the real check.
  }
  return null;
}

/** "…; try again after HH:MM" from the reset header, or "" when unusable. */
function rateLimitRetryTime(headers: Headers): string {
  const reset = Number(headers.get("x-ratelimit-reset"));
  if (!Number.isFinite(reset) || reset <= 0) return "";
  const at = new Date(reset * 1000);
  // A finite but absurd reset lands outside the Date range; drop the suffix
  // instead of printing NaN:NaN.
  if (Number.isNaN(at.getTime())) return "";
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `; try again after ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export interface GithubRelease {
  tag_name: string;
  html_url: string;
  prerelease: boolean;
  draft: boolean;
  body?: string | null;
  assets?: Array<{ name: string; browser_download_url: string }>;
}

/** Map the request timeout to the plan's user-facing message; pass the rest through. */
function asCheckError(err: unknown): Error {
  if (err instanceof Error && err.name === "TimeoutError") return new Error("GitHub didn't respond");
  return err instanceof Error ? err : new Error(String(err));
}

export async function checkForUpdate(): Promise<UpdateInfo | null> {
  const fake = fakeUpdateCheck();
  if (fake) {
    if (fake.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, fake.delayMs));
    if (fake.result === "failed") throw new Error("GitHub API 500");
    if (fake.result === "available") {
      return {
        version: "999.0.0",
        url: "https://github.com/framwrk/crane/releases/tag/v999.0.0",
        prerelease: false,
        downloadUrl: null,
        notes: "### Added\n\n- A test release used by the UI suites.\n",
      };
    }
    return null;
  }
  const includePrerelease = getPreferences().receivePrereleaseUpdates;
  const url = includePrerelease
    ? `https://api.github.com/repos/${REPO}/releases?per_page=10`
    : `https://api.github.com/repos/${REPO}/releases/latest`;
  let res: Response;
  try {
    res = await fetch(url, {
      // No HTTP cache: every explicit recheck must reach GitHub again.
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      headers: { Accept: "application/vnd.github+json", "User-Agent": "crane-update-check" },
    });
  } catch (err) {
    throw asCheckError(err);
  }
  if (!includePrerelease && res.status === 404) {
    // Every Crane release is a prerelease, so /releases/latest answers 404
    // when prereleases are hidden: that is up to date, not a failure.
    return null;
  }
  if ((res.status === 403 || res.status === 429) && res.headers.get("x-ratelimit-remaining") === "0") {
    throw new Error(`GitHub rate limit reached${rateLimitRetryTime(res.headers)}`);
  }
  if (!res.ok) throw new Error(`GitHub API ${res.status}`);
  let body: GithubRelease | GithubRelease[];
  try {
    body = (await res.json()) as GithubRelease | GithubRelease[];
  } catch (err) {
    throw asCheckError(err);
  }
  const releases = Array.isArray(body) ? body : [body];

  const current = app.getVersion();
  let best: { release: GithubRelease; version: string } | null = null;
  for (const release of releases) {
    if (release.draft) continue;
    if (release.prerelease && !includePrerelease) continue;
    const parsed = parseVersion(release.tag_name);
    if (!parsed) continue;
    const version = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
    if (compareVersions(version, current) <= 0) continue;
    if (best && compareVersions(version, best.version) <= 0) continue;
    best = { release, version };
  }
  if (!best) return null;
  return {
    version: best.version,
    url: best.release.html_url,
    prerelease: best.release.prerelease,
    downloadUrl: best.release.assets?.find((a) => isUpdateAsset(a.name))?.browser_download_url ?? null,
    notes: typeof best.release.body === "string" ? best.release.body.slice(0, MAX_NOTES_LENGTH) : null,
  };
}

/** On-launch (delayed) + daily checks; notify() fires only on a newer version. */
export function startUpdateChecks(notify: (info: UpdateInfo) => void): void {
  const run = async (): Promise<void> => {
    try {
      if (!getPreferences().automaticallyCheckForUpdates) return;
      const info = await checkForUpdate();
      if (info) notify(info);
    } catch (err) {
      log("update-check failed", (err as Error).message);
    }
  };
  setTimeout(() => void run(), 10_000);
  setInterval(() => void run(), CHECK_INTERVAL_MS);
}
