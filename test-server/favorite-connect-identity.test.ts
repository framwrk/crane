import { afterEach, expect, test } from "bun:test";
import { connectFavorite, shouldShowAddFavorite } from "../src/renderer/src/store/favorite.store";
import { dismissToast, getState, setBackend, setFavorites } from "../src/renderer/src/store/pane.store";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { connectRemote } from "../src/renderer/src/store/sftp.store";

const originalWindow = globalThis.window;
let sessionSeq = 0;

afterEach(async () => {
  // The store is shared by every offline test file in one process; don't leave
  // toasts (and their 6 s timers) for the next file to trip over.
  for (const toast of getState().toasts) dismissToast(toast.id);
  await new Promise((resolve) => setTimeout(resolve, 200));
  setBackend("right", { kind: "none" });
  setBackend("left", { kind: "none" });
  setFavorites([]);
  globalThis.window = originalWindow;
});

function installWindow(favorite: Favorite | null): void {
  (globalThis as { window?: unknown }).window = {
    crane: {
      sftp: {
        connect: async () => ({ sessionId: `remote-${++sessionSeq}`, initialPath: "/" }),
        list: async (_sessionId: string, path: string) => ({ path, entries: [], availBytes: null }),
        disconnect: async () => {},
      },
      favorites: {
        connect: async () => ({ sessionId: `favorite-${++sessionSeq}`, initialPath: "/", favorite }),
        list: async () => (favorite ? [favorite] : []),
      },
      fs: { homeDir: async () => "/Users/crane" },
    },
  };
}

function favorite(overrides: Partial<Favorite>): Favorite {
  return {
    id: "favorite-1",
    name: "Example",
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    authMethod: "password",
    secretStored: true,
    colorLabel: "none",
    sortOrder: 0,
    createdAt: 0,
    ...overrides,
  };
}

/** The pane's identity must match the same Favorite on both connect paths. */
async function expectBothPathsMatch(saved: Favorite, profile: ConnectProfile): Promise<void> {
  installWindow(saved);
  setFavorites([saved]);

  await connectRemote(profile);
  const quick = getState().panes.right.backend;
  expect(quick.kind).toBe("sftp");
  expect(shouldShowAddFavorite(quick, [saved])).toBe(false);

  setBackend("right", { kind: "none" });
  await connectFavorite(saved.id);
  const fromFavorite = getState().panes.right.backend;
  expect(fromFavorite.kind).toBe("sftp");
  expect(shouldShowAddFavorite(fromFavorite, [saved])).toBe(false);
}

test("F2: an S3 preset with a custom endpoint matches on both connect paths", async () => {
  const saved = favorite({
    protocol: "s3",
    host: "bucket",
    port: 443,
    username: "AKIAEXAMPLE",
    authMethod: "s3",
    s3Preset: "gcs",
    s3Bucket: "bucket",
    s3Endpoint: "https://storage.googleapis.com",
    s3Region: "us-east1",
    s3ForcePathStyle: true,
  });
  await expectBothPathsMatch(saved, {
    protocol: "s3",
    host: "bucket",
    port: 443,
    username: "AKIAEXAMPLE",
    auth: { method: "s3", secretAccessKey: "supplied-later" },
    s3: {
      preset: "gcs",
      bucket: "bucket",
      endpoint: "https://storage.googleapis.com",
      region: "us-east1",
      forcePathStyle: true,
    },
  });
});

test("F2: an SMB share and domain match on both connect paths", async () => {
  const saved = favorite({
    protocol: "smb",
    host: "files.example.test",
    port: 445,
    username: "crane",
    smbShare: "media",
    smbDomain: "WORK",
  });
  await expectBothPathsMatch(saved, {
    protocol: "smb",
    host: "files.example.test",
    port: 445,
    username: "crane",
    auth: { method: "password", password: "supplied-later" },
    smb: { share: "media", domain: "WORK" },
  });
});

test("F2: a WebDAV root matches on both connect paths", async () => {
  const saved = favorite({
    protocol: "webdavs",
    host: "dav.example.test",
    port: 443,
    username: "crane",
    webdavRoot: "/dav/files/crane",
  });
  await expectBothPathsMatch(saved, {
    protocol: "webdavs",
    host: "dav.example.test",
    port: 443,
    username: "crane",
    auth: { method: "password", password: "supplied-later" },
    webdav: { root: "/dav/files/crane" },
  });
});
