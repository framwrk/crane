import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { DEFAULT_PREFERENCES } from "../src/shared/prefs/prefs.constants";
import type { Preferences } from "../src/shared/prefs/prefs.types";
import type { UpdateInfo } from "../src/shared/update/update.types";
import { join } from "node:path";
import { tmpdir } from "node:os";

let receivePrereleaseUpdates = false;
let packaged = false;
mock.module("electron", () => ({
  app: {
    getVersion: () => "0.12.0",
    get isPackaged() {
      return packaged;
    },
    quit: () => {},
    getPath: () => join(tmpdir(), "crane-update-checker"),
  },
  // Bun keeps the export names of the first stand-in in a process, and update-download.test.ts needs this one.
  dialog: {},
  shell: { openPath: async () => "" },
}));
mock.module("../src/main/services/logger", () => ({ log: () => {} }));
mock.module("../src/main/services/prefs-store", () => ({
  getPreferences: () => ({ ...DEFAULT_PREFERENCES, receivePrereleaseUpdates, automaticallyCheckForUpdates: true }),
  setPreferences: (patch: Partial<Preferences>) => ({ ...DEFAULT_PREFERENCES, ...patch }),
  setPreferenceRow: () => {},
  getPreferenceRow: () => null,
}));

type FetchCall = { url: string; cache: string };
const realFetch = globalThis.fetch;
let fetchCalls: FetchCall[] = [];
let mockStatus = 200;
let mockHeaders: Record<string, string> = {};
let latestRelease: unknown = {
  tag_name: "v0.13.0",
  html_url: "https://github.com/framwrk/crane/releases/tag/v0.13.0",
  prerelease: false,
  draft: false,
  assets: [],
};

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetchCalls.push({ url: String(input), cache: String(init?.cache ?? "default") });
  return new Response(mockStatus === 200 ? JSON.stringify(latestRelease) : "github error", {
    status: mockStatus,
    headers: mockHeaders,
  });
}) as typeof fetch;

let checker: typeof import("../src/main/services/update-checker");

beforeAll(async () => {
  checker = await import("../src/main/services/update-checker");
});

afterAll(() => {
  globalThis.fetch = realFetch;
});

test("every check fetches GitHub again with no HTTP cache", async () => {
  fetchCalls = [];
  const first = await checker.checkForUpdate();
  const second = await checker.checkForUpdate();
  expect(first).toMatchObject({ version: "0.13.0" });
  expect(second).toMatchObject({ version: "0.13.0" });
  expect(fetchCalls).toHaveLength(2);
  expect(fetchCalls[0]?.url).toBe("https://api.github.com/repos/framwrk/crane/releases/latest");
  for (const call of fetchCalls) {
    expect(call.cache).toBe("no-store");
    expect(call.url).toBe("https://api.github.com/repos/framwrk/crane/releases/latest");
  }
});

test("a same-version release means the app is current", async () => {
  latestRelease = {
    ...(latestRelease as Record<string, unknown>),
    tag_name: "v0.12.0",
    html_url: "https://github.com/framwrk/crane/releases/tag/v0.12.0",
  };
  fetchCalls = [];
  const result: UpdateInfo | null = await checker.checkForUpdate();
  expect(result).toBeNull();
  expect(fetchCalls).toHaveLength(1);
  expect(fetchCalls[0]?.cache).toBe("no-store");
});

test("a prerelease preference lists releases instead of the latest endpoint", async () => {
  receivePrereleaseUpdates = true;
  latestRelease = [
    {
      tag_name: "v0.13.0",
      html_url: "https://github.com/framwrk/crane/releases/tag/v0.13.0",
      prerelease: false,
      draft: false,
      assets: [],
    },
  ];
  fetchCalls = [];
  const result = await checker.checkForUpdate();
  expect(result).toMatchObject({ version: "0.13.0" });
  expect(fetchCalls[0]?.url).toBe("https://api.github.com/repos/framwrk/crane/releases?per_page=10");
  expect(fetchCalls[0]?.cache).toBe("no-store");
});

test("a 404 on /releases/latest is up to date while prereleases are hidden", async () => {
  receivePrereleaseUpdates = false;
  mockStatus = 404;
  fetchCalls = [];
  try {
    const result: UpdateInfo | null = await checker.checkForUpdate();
    expect(result).toBeNull();
    expect(fetchCalls[0]?.url).toBe("https://api.github.com/repos/framwrk/crane/releases/latest");
  } finally {
    mockStatus = 200;
  }
});

test("a 404 on the releases list stays a failure", async () => {
  receivePrereleaseUpdates = true;
  mockStatus = 404;
  try {
    await expect(checker.checkForUpdate()).rejects.toThrow("GitHub API 404");
  } finally {
    mockStatus = 200;
  }
});

test("a rate-limited 403 and 429 name the hour the limit resets", async () => {
  receivePrereleaseUpdates = false;
  mockHeaders = {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 1200),
  };
  try {
    for (const status of [403, 429]) {
      mockStatus = status;
      await expect(checker.checkForUpdate()).rejects.toThrow(/^GitHub rate limit reached; try again after \d{2}:\d{2}$/);
    }
  } finally {
    mockStatus = 200;
    mockHeaders = {};
  }
});

test("an unusable rate-limit reset drops the try-again suffix", async () => {
  receivePrereleaseUpdates = false;
  mockStatus = 403;
  mockHeaders = {
    "x-ratelimit-remaining": "0",
    "x-ratelimit-reset": "1e20",
  };
  try {
    await expect(checker.checkForUpdate()).rejects.toThrow(/^GitHub rate limit reached$/);
  } finally {
    mockStatus = 200;
    mockHeaders = {};
  }
});

test("a plain 403 keeps the generic GitHub API error", async () => {
  mockStatus = 403;
  mockHeaders = {};
  try {
    await expect(checker.checkForUpdate()).rejects.toThrow("GitHub API 403");
  } finally {
    mockStatus = 200;
  }
});

test("a hung request rejects on the checker's timeout", async () => {
  const realTimeout = AbortSignal.timeout;
  let requestedMs = 0;
  AbortSignal.timeout = ((ms: number) => {
    requestedMs = ms;
    return realTimeout(50);
  }) as typeof AbortSignal.timeout;
  const mockedFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    if (!signal) return new Response("{}", { status: 200 });
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  }) as typeof fetch;
  try {
    let caught: unknown;
    try {
      await checker.checkForUpdate();
    } catch (err) {
      caught = err;
    }
    expect(requestedMs).toBe(15_000);
    expect((caught as Error | undefined)?.message).toBe("GitHub didn't respond");
  } finally {
    AbortSignal.timeout = realTimeout;
    globalThis.fetch = mockedFetch;
  }
});

test("a fetch that rejects with a TimeoutError reads as no response", async () => {
  const mockedFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
  }) as unknown as typeof fetch;
  try {
    await expect(checker.checkForUpdate()).rejects.toThrow("GitHub didn't respond");
  } finally {
    globalThis.fetch = mockedFetch;
  }
});

test("a response body that times out mid-read reads as no response", async () => {
  const mockedFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
    }) as unknown as Response) as typeof fetch;
  try {
    await expect(checker.checkForUpdate()).rejects.toThrow("GitHub didn't respond");
  } finally {
    globalThis.fetch = mockedFetch;
  }
});

test("a packaged app ignores CRANE_TEST_UPDATE_FAKE and asks GitHub", async () => {
  packaged = true;
  process.env["CRANE_TEST_UPDATE_FAKE"] = '{"result":"current","delayMs":0}';
  fetchCalls = [];
  try {
    // The fake says "current", but GitHub (mocked) has 0.13.0 over 0.12.0.
    const result = await checker.checkForUpdate();
    expect(result).toMatchObject({ version: "0.13.0" });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe("https://api.github.com/repos/framwrk/crane/releases/latest");
  } finally {
    packaged = false;
    delete process.env["CRANE_TEST_UPDATE_FAKE"];
  }
});

test("in development the fake answer replaces the GitHub request", async () => {
  process.env["CRANE_TEST_UPDATE_FAKE"] = '{"result":"current","delayMs":0}';
  fetchCalls = [];
  try {
    const result = await checker.checkForUpdate();
    expect(result).toBeNull();
    expect(fetchCalls).toHaveLength(0);
  } finally {
    delete process.env["CRANE_TEST_UPDATE_FAKE"];
  }
});
