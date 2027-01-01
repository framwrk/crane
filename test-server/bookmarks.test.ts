import type { Bookmark, BookmarkInput } from "../src/shared/bookmark/bookmark.types";
import type { Favorite, FavoriteInput } from "../src/shared/favorite/favorite.types";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import type Database from "better-sqlite3";
import type { DirListing } from "../src/shared/fs/fs.types";
import { join } from "node:path";
import { openTestDatabase } from "./test-database";
import { platform } from "../src/shared/platform/platform.utils";
import { tmpdir } from "node:os";

let dir: string;
let dbFile: string;
let db: Database.Database;
let initializeDatabase: typeof import("../src/main/services/database-schema").initializeDatabase;
let favorites: typeof import("../src/main/services/favorite-store.service");
let bookmarks: typeof import("../src/main/services/bookmark-store.service");
const secrets = new Map<string, string>();

function openDb(): Database.Database {
  const opened = openTestDatabase(dbFile);
  initializeDatabase(opened);
  return opened;
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "crane-bookmarks-"));
  dbFile = join(dir, "crane.db");
  ({ initializeDatabase } = await import("../src/main/services/database-schema"));
  db = openDb();
  mock.module("../src/main/services/database", () => ({ getDb: () => db }));
  mock.module("../src/main/services/secrets", () => ({
    storeSecret: (id: string, secret: string) => secrets.set(id, secret),
    readSecret: (id: string) => secrets.get(id) ?? null,
    deleteSecret: (id: string) => secrets.delete(id),
  }));
  favorites = await import("../src/main/services/favorite-store.service");
  bookmarks = await import("../src/main/services/bookmark-store.service");
});

afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
  mock.restore();
});

beforeEach(() => {
  db.exec("DELETE FROM location_bookmarks; DELETE FROM favorites;");
  secrets.clear();
});

function favoriteInput(overrides: Partial<FavoriteInput> = {}): FavoriteInput {
  return {
    name: "Web",
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    authMethod: "password",
    colorLabel: "none",
    ...overrides,
  };
}

function code(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code;
  }
  return undefined;
}

function bookmarkRows(): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM location_bookmarks").get() as { n: number }).n;
}

describe("schema", () => {
  test("a fresh database gets the bookmark table next to favorites", () => {
    const fresh = openTestDatabase(join(dir, "fresh.db"));
    initializeDatabase(fresh);
    const tables = (fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(
      (t) => t.name,
    );
    expect(tables).toContain("favorites");
    expect(tables).toContain("location_bookmarks");
    fresh.close();
  });

  test("an existing database keeps its favorites and initializing again is idempotent", () => {
    const legacy = openTestDatabase(join(dir, "legacy.db"));
    legacy.exec(`
      CREATE TABLE favorites (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, protocol TEXT NOT NULL DEFAULT 'sftp', host TEXT NOT NULL,
        port INTEGER NOT NULL DEFAULT 22, username TEXT NOT NULL, auth_method TEXT NOT NULL,
        secret_stored INTEGER NOT NULL DEFAULT 0, private_key_path TEXT, remote_path TEXT, local_path TEXT,
        note TEXT, color_label TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
        last_used_at INTEGER
      );
      INSERT INTO favorites (id, name, host, username, auth_method, created_at)
        VALUES ('0f8fad5b-d9cb-469f-a165-70867728950e', 'Legacy', 'old.test', 'me', 'password', 1);
    `);
    initializeDatabase(legacy);
    legacy
      .prepare(
        `INSERT INTO location_bookmarks (id, label, location, path, sort_order, created_at)
         VALUES ('7c9e6679-7425-40de-944b-e07fc1f90ae7', 'Home', 'local', '/Users/me', 1, 1)`,
      )
      .run();
    initializeDatabase(legacy);
    const favs = legacy.prepare("SELECT id, name, host FROM favorites").all();
    expect(favs).toEqual([{ id: "0f8fad5b-d9cb-469f-a165-70867728950e", name: "Legacy", host: "old.test" }]);
    expect((legacy.prepare("SELECT COUNT(*) AS n FROM location_bookmarks").get() as { n: number }).n).toBe(1);
    legacy.close();
  });

  test("the table itself refuses a remote row without a favorite or a local row with one", () => {
    const insert = db.prepare(
      `INSERT INTO location_bookmarks (id, label, location, path, favorite_id, endpoint, sort_order, created_at)
       VALUES (?, 'x', ?, '/x', ?, ?, 1, 1)`,
    );
    expect(() => insert.run("a3bb189e-8bf9-3888-9912-ace4e6543002", "remote", null, null)).toThrow();
    expect(() =>
      insert.run("b3bb189e-8bf9-3888-9912-ace4e6543002", "local", "0f8fad5b-d9cb-469f-a165-70867728950e", "{}"),
    ).toThrow();
    expect(() => insert.run("c3bb189e-8bf9-3888-9912-ace4e6543002", "sideways", null, null)).toThrow();
  });
});

describe("creating bookmarks", () => {
  test("a local bookmark round-trips with a trimmed label and normalized path", () => {
    const { bookmark, created } = bookmarks.addBookmark({
      label: "  Projects ",
      location: "local",
      path: "/Users/me//Projects/",
    });
    expect(created).toBe(true);
    expect(bookmark).toMatchObject({ label: "Projects", location: "local", path: "/Users/me/Projects", status: "available" });
    expect(bookmark.favoriteId).toBeUndefined();
    expect(bookmark.endpoint).toBeUndefined();
    expect(bookmarks.listBookmarks()).toEqual([bookmark]);
  });

  test("path case and server spelling are preserved", () => {
    const { bookmark } = bookmarks.addBookmark({ label: "Mixed", location: "local", path: "/Volumes/Data/MiXeD Case" });
    expect(bookmark.path).toBe("/Volumes/Data/MiXeD Case");
    const other = bookmarks.addBookmark({ label: "lower", location: "local", path: "/Volumes/Data/mixed case" });
    expect(other.created).toBe(true);
  });

  test("a remote bookmark snapshots the favorite's non-secret identity", () => {
    const fav = favorites.saveFavorite(favoriteInput({ remotePath: "/srv" }), "hunter2");
    const { bookmark } = bookmarks.addBookmark({ label: "Logs", location: "remote", path: "/var/log", favoriteId: fav.id });
    expect(bookmark).toMatchObject({
      location: "remote",
      path: "/var/log",
      favoriteId: fav.id,
      status: "available",
      endpoint: { protocol: "sftp", host: "example.test", port: 22, username: "crane" },
    });
    const raw = JSON.stringify(db.prepare("SELECT * FROM location_bookmarks").all());
    expect(raw).not.toContain("hunter2");
    expect(raw).not.toContain("password");
  });

  const protocols: Array<[string, FavoriteInput]> = [
    ["sftp", favoriteInput()],
    ["scp", favoriteInput({ protocol: "scp" })],
    ["ftp", favoriteInput({ protocol: "ftp", port: 21 })],
    ["ftps", favoriteInput({ protocol: "ftps", port: 21 })],
    ["ftps-implicit", favoriteInput({ protocol: "ftps-implicit", port: 990 })],
    ["smb", favoriteInput({ protocol: "smb", port: 445, smbShare: "Public", smbDomain: "WORKGROUP" })],
    ["webdav", favoriteInput({ protocol: "webdav", port: 80, webdavRoot: "/dav/files/crane" })],
    ["webdavs", favoriteInput({ protocol: "webdavs", port: 443 })],
    [
      "s3",
      favoriteInput({
        protocol: "s3",
        host: "s3.amazonaws.com",
        port: 443,
        username: "AKIAEXAMPLE",
        authMethod: "s3",
        s3Region: "us-east-1",
        s3Bucket: "media",
      }),
    ],
  ];
  for (const [protocol, input] of protocols) {
    test(`every remote protocol is accepted: ${protocol}`, () => {
      const fav = favorites.saveFavorite(input);
      const { bookmark } = bookmarks.addBookmark({ label: protocol, location: "remote", path: "/a/b", favoriteId: fav.id });
      expect(bookmark.status).toBe("available");
      expect(bookmark.endpoint?.protocol).toBe(protocol);
    });
  }

  test("an S3 bookmark stores the bucket and the bucket-absolute key prefix", () => {
    const fav = favorites.saveFavorite(
      favoriteInput({
        protocol: "s3",
        host: "s3.amazonaws.com",
        port: 443,
        username: "AKIAEXAMPLE",
        authMethod: "s3",
        s3Region: "eu-west-1",
        s3Bucket: "archive",
        remotePath: "/logs/",
      }),
    );
    const { bookmark } = bookmarks.addBookmark({ label: "2026", location: "remote", path: "/2026/12", favoriteId: fav.id });
    expect(bookmark.endpoint?.s3?.bucket).toBe("archive");
    expect(bookmark.s3KeyPrefix).toBe("logs/2026/12");

    const root = bookmarks.addBookmark({ label: "Root", location: "remote", path: "/", favoriteId: fav.id }).bookmark;
    expect(root.s3KeyPrefix).toBe("logs");
  });

  test("non-S3 bookmarks carry no key prefix", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    expect(bookmark.s3KeyPrefix).toBeUndefined();
  });
});

describe("duplicates", () => {
  test("the same normalized target resolves to the first bookmark and keeps its label", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    const first = bookmarks.addBookmark({ label: "Logs", location: "remote", path: "/var/log", favoriteId: fav.id });
    const again = bookmarks.addBookmark({ label: "Other", location: "remote", path: "/var//log/", favoriteId: fav.id });
    expect(again.created).toBe(false);
    expect(again.bookmark).toEqual(first.bookmark);
    expect(bookmarkRows()).toBe(1);
  });

  test("the same path on a different favorite or on the Mac is a separate bookmark", () => {
    const a = favorites.saveFavorite(favoriteInput({ username: "alice" }));
    const b = favorites.saveFavorite(favoriteInput({ username: "bob" }));
    expect(bookmarks.addBookmark({ label: "a", location: "remote", path: "/srv", favoriteId: a.id }).created).toBe(true);
    expect(bookmarks.addBookmark({ label: "b", location: "remote", path: "/srv", favoriteId: b.id }).created).toBe(true);
    expect(bookmarks.addBookmark({ label: "l", location: "local", path: "/srv" }).created).toBe(true);
    expect(bookmarkRows()).toBe(3);
  });
});

describe("validation", () => {
  const invalidInputs: Array<[string, unknown]> = [
    ["relative path", { label: "x", location: "local", path: "Users/me" }],
    ["empty path", { label: "x", location: "local", path: "" }],
    ["tilde path", { label: "x", location: "local", path: "~/Documents" }],
    ["dot segment", { label: "x", location: "local", path: "/Users/./me" }],
    ["dot-dot segment", { label: "x", location: "local", path: "/Users/me/../root" }],
    ["control character", { label: "x", location: "local", path: "/Users/me\nevil" }],
    ["NUL", { label: "x", location: "local", path: "/Users/me\u0000" }],
    ["non-string path", { label: "x", location: "local", path: 42 }],
    ["empty label", { label: "   ", location: "local", path: "/Users/me" }],
    ["label with control character", { label: "a\u0007b", location: "local", path: "/Users/me" }],
    ["overlong label", { label: "x".repeat(256), location: "local", path: "/Users/me" }],
    ["unknown location", { label: "x", location: "cloud", path: "/Users/me" }],
    [
      "local with a favorite",
      { label: "x", location: "local", path: "/x", favoriteId: "0f8fad5b-d9cb-469f-a165-70867728950e" },
    ],
    ["remote without a favorite", { label: "x", location: "remote", path: "/x" }],
    ["malformed favorite id", { label: "x", location: "remote", path: "/x", favoriteId: "'; DROP TABLE favorites; --" }],
    ["not an object", "/Users/me"],
    ["null", null],
  ];
  for (const [name, input] of invalidInputs) {
    test(`rejects ${name} with EINVAL and stores nothing`, () => {
      expect(code(() => bookmarks.addBookmark(input))).toBe("EINVAL");
      expect(bookmarkRows()).toBe(0);
    });
  }

  test("a missing favorite cannot be bookmarked", () => {
    const input = { label: "x", location: "remote", path: "/x", favoriteId: "0f8fad5b-d9cb-469f-a165-70867728950e" };
    expect(code(() => bookmarks.addBookmark(input))).toBe("ENOENT");
    expect(bookmarkRows()).toBe(0);
  });

  test("an S3 favorite whose stored prefix is unusable cannot be bookmarked", () => {
    const fav = favorites.saveFavorite(
      favoriteInput({
        protocol: "s3",
        host: "s3.amazonaws.com",
        port: 443,
        username: "AKIAEXAMPLE",
        authMethod: "s3",
        s3Region: "us-east-1",
        s3Bucket: "media",
        remotePath: "/a/../b",
      }),
    );
    expect(code(() => bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id }))).toBe(
      "EINVAL",
    );
  });

  test("rename, remove, reorder and reassign reject malformed ids", () => {
    expect(code(() => bookmarks.renameBookmark("nope", "x"))).toBe("EINVAL");
    expect(code(() => bookmarks.removeBookmark(7))).toBe("EINVAL");
    expect(code(() => bookmarks.reorderBookmarks(["nope"]))).toBe("EINVAL");
    expect(code(() => bookmarks.reorderBookmarks("nope"))).toBe("EINVAL");
    expect(code(() => bookmarks.reassignBookmark("nope", "0f8fad5b-d9cb-469f-a165-70867728950e"))).toBe("EINVAL");
  });
});

describe("rename and remove", () => {
  test("rename changes only the label and validates it", () => {
    const { bookmark } = bookmarks.addBookmark({ label: "Old", location: "local", path: "/Users/me" });
    const renamed = bookmarks.renameBookmark(bookmark.id, " New ");
    expect(renamed).toEqual({ ...bookmark, label: "New" });
    expect(code(() => bookmarks.renameBookmark(bookmark.id, ""))).toBe("EINVAL");
    expect(bookmarks.listBookmarks()[0].label).toBe("New");
  });

  test("renaming an unknown bookmark is ENOENT", () => {
    expect(code(() => bookmarks.renameBookmark("0f8fad5b-d9cb-469f-a165-70867728950e", "x"))).toBe("ENOENT");
  });

  test("removing a bookmark keeps its favorite and secret", () => {
    const fav = favorites.saveFavorite(favoriteInput(), "hunter2");
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    bookmarks.removeBookmark(bookmark.id);
    expect(bookmarks.listBookmarks()).toEqual([]);
    expect(favorites.getFavorite(fav.id)).not.toBeNull();
    expect(secrets.get(fav.id)).toBe("hunter2");
  });
});

describe("favorite changes", () => {
  test("deleting the favorite leaves the bookmark, marked unavailable", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    favorites.removeFavorite(fav.id);
    const [bookmark] = bookmarks.listBookmarks();
    expect(bookmark.status).toBe("favoriteMissing");
    expect(bookmark.favoriteId).toBe(fav.id);
  });

  test("renaming the favorite or changing its startup paths keeps the bookmark available", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    favorites.saveFavorite(favoriteInput({ id: fav.id, name: "Renamed", remotePath: "/home", localPath: "/tmp" }));
    expect(bookmarks.listBookmarks()[0].status).toBe("available");
  });

  const identityChanges: Array<[string, Partial<FavoriteInput>]> = [
    ["protocol", { protocol: "scp" }],
    ["host", { host: "other.test" }],
    ["port", { port: 2222 }],
    ["username", { username: "root" }],
  ];
  for (const [field, change] of identityChanges) {
    test(`changing the favorite's ${field} requires reassignment`, () => {
      const fav = favorites.saveFavorite(favoriteInput());
      bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
      favorites.saveFavorite(favoriteInput({ id: fav.id, ...change }));
      expect(bookmarks.listBookmarks()[0].status).toBe("identityChanged");
    });
  }

  test("changing an SMB share or WebDAV root requires reassignment", () => {
    const smb = favorites.saveFavorite(favoriteInput({ protocol: "smb", port: 445, smbShare: "Public" }));
    const dav = favorites.saveFavorite(favoriteInput({ protocol: "webdav", port: 80, webdavRoot: "/dav" }));
    bookmarks.addBookmark({ label: "smb", location: "remote", path: "/x", favoriteId: smb.id });
    bookmarks.addBookmark({ label: "dav", location: "remote", path: "/x", favoriteId: dav.id });
    favorites.saveFavorite(favoriteInput({ id: smb.id, protocol: "smb", port: 445, smbShare: "Media" }));
    favorites.saveFavorite(favoriteInput({ id: dav.id, protocol: "webdav", port: 80, webdavRoot: "/other" }));
    expect(bookmarks.listBookmarks().map((b) => b.status)).toEqual(["identityChanged", "identityChanged"]);
  });

  test("changing an S3 bucket or starting prefix requires reassignment", () => {
    const s3 = (overrides: Partial<FavoriteInput> = {}): FavoriteInput =>
      favoriteInput({
        protocol: "s3",
        host: "s3.amazonaws.com",
        port: 443,
        username: "AKIAEXAMPLE",
        authMethod: "s3",
        s3Region: "us-east-1",
        s3Bucket: "media",
        remotePath: "/photos",
        ...overrides,
      });
    const byBucket = favorites.saveFavorite(s3());
    const byPrefix = favorites.saveFavorite(s3({ name: "Prefix" }));
    bookmarks.addBookmark({ label: "bucket", location: "remote", path: "/2026", favoriteId: byBucket.id });
    bookmarks.addBookmark({ label: "prefix", location: "remote", path: "/2026", favoriteId: byPrefix.id });
    favorites.saveFavorite(s3({ id: byBucket.id, s3Bucket: "other" }));
    favorites.saveFavorite(s3({ id: byPrefix.id, name: "Prefix", remotePath: "/videos" }));
    expect(bookmarks.listBookmarks().map((b) => b.status)).toEqual(["identityChanged", "identityChanged"]);
  });

  test("an S3 prefix written differently but canonically equal keeps the bookmark available", () => {
    const input = favoriteInput({
      protocol: "s3",
      host: "s3.amazonaws.com",
      port: 443,
      username: "AKIAEXAMPLE",
      authMethod: "s3",
      s3Region: "us-east-1",
      s3Bucket: "media",
      remotePath: "photos",
    });
    const fav = favorites.saveFavorite(input);
    bookmarks.addBookmark({ label: "x", location: "remote", path: "/2026", favoriteId: fav.id });
    favorites.saveFavorite({ ...input, id: fav.id, remotePath: "/photos/" });
    expect(bookmarks.listBookmarks()[0].status).toBe("available");
  });

  test("two favorites on the same host with different users never share a bookmark", () => {
    const alice = favorites.saveFavorite(favoriteInput({ username: "alice" }));
    const bob = favorites.saveFavorite(favoriteInput({ username: "bob" }));
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "remote", path: "/srv", favoriteId: alice.id });
    expect(bookmark.endpoint?.username).toBe("alice");
    // Pointing Alice's favorite at Bob's account makes the bookmark stale, not Bob's.
    favorites.saveFavorite(favoriteInput({ id: alice.id, username: "bob" }));
    expect(bookmarks.listBookmarks()[0]).toMatchObject({ favoriteId: alice.id, status: "identityChanged" });
    expect(bob.id).not.toBe(alice.id);
  });

  test("reassigning refreshes the snapshot, and refuses a missing favorite or a duplicate target", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    favorites.saveFavorite(favoriteInput({ id: fav.id, host: "moved.test" }));
    expect(bookmarks.listBookmarks()[0].status).toBe("identityChanged");

    const refreshed = bookmarks.reassignBookmark(bookmark.id, fav.id);
    expect(refreshed).toMatchObject({ id: bookmark.id, status: "available", endpoint: { host: "moved.test" } });

    expect(code(() => bookmarks.reassignBookmark(bookmark.id, "0f8fad5b-d9cb-469f-a165-70867728950e"))).toBe("ENOENT");

    const other = favorites.saveFavorite(favoriteInput({ username: "other" }));
    bookmarks.addBookmark({ label: "y", location: "remote", path: "/x", favoriteId: other.id });
    expect(code(() => bookmarks.reassignBookmark(bookmark.id, other.id))).toBe("EEXIST");
    expect(bookmarks.listBookmarks().find((b) => b.id === bookmark.id)?.favoriteId).toBe(fav.id);
  });

  test("a local bookmark cannot be reassigned to a favorite", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "local", path: "/x" });
    expect(code(() => bookmarks.reassignBookmark(bookmark.id, fav.id))).toBe("EINVAL");
  });

  test("a stored row with a corrupt snapshot reads as identityChanged instead of failing the list", () => {
    const fav = favorites.saveFavorite(favoriteInput());
    const { bookmark } = bookmarks.addBookmark({ label: "x", location: "remote", path: "/x", favoriteId: fav.id });
    db.prepare("UPDATE location_bookmarks SET endpoint = 'not json' WHERE id = ?").run(bookmark.id);
    expect(bookmarks.listBookmarks()[0]).toMatchObject({ id: bookmark.id, status: "identityChanged" });
  });
});

describe("ordering", () => {
  test("new bookmarks append, reorder persists, and a reopened database returns the same order", () => {
    const ids = ["A", "B", "C", "D"].map(
      (label) => bookmarks.addBookmark({ label, location: "local", path: `/${label}` }).bookmark.id,
    );
    expect(bookmarks.listBookmarks().map((b) => b.label)).toEqual(["A", "B", "C", "D"]);

    bookmarks.reorderBookmarks([ids[2], ids[0]]);
    const expected = ["C", "A", "B", "D"];
    expect(bookmarks.listBookmarks().map((b) => b.label)).toEqual(expected);

    db.close();
    db = openDb();
    expect(bookmarks.listBookmarks().map((b) => b.label)).toEqual(expected);

    bookmarks.addBookmark({ label: "E", location: "local", path: "/E" });
    expect(bookmarks.listBookmarks().map((b) => b.label)).toEqual([...expected, "E"]);
  });

  test("reorder rejects duplicates and unknown ids without changing the order", () => {
    const a = bookmarks.addBookmark({ label: "A", location: "local", path: "/A" }).bookmark.id;
    const b = bookmarks.addBookmark({ label: "B", location: "local", path: "/B" }).bookmark.id;
    expect(code(() => bookmarks.reorderBookmarks([b, b]))).toBe("EINVAL");
    expect(code(() => bookmarks.reorderBookmarks([b, "0f8fad5b-d9cb-469f-a165-70867728950e"]))).toBe("ENOENT");
    expect(bookmarks.listBookmarks().map((x) => x.id)).toEqual([a, b]);
  });
});

// ---------------------------------------------------------------------------
// Step 2: opening bookmarks from the renderer. These drive the real pane store
// against a fake preload API, so only the main-process calls are stubbed.
// ---------------------------------------------------------------------------

type PaneStore = typeof import("../src/renderer/src/store/pane.store");
type ModalStore = typeof import("../src/renderer/src/store/modal.store");
type BookmarkStore = typeof import("../src/renderer/src/store/bookmark.store");
type FavoriteUtils = typeof import("../src/shared/favorite/favorite.utils");
type BookmarkDialogRequest = import("../src/renderer/src/store/pane.store").BookmarkDialogRequest;

describe("bookmark navigation", () => {
  let pane: PaneStore;
  let modal: ModalStore;
  let nav: BookmarkStore;
  let favUtils: FavoriteUtils;
  const originalWindow = globalThis.window;

  interface Calls {
    connects: string[];
    lists: Array<[string, string]>;
    localLists: string[];
    disconnects: string[];
    bookmarkCalls: Array<[string, ...unknown[]]>;
    saveSessions: string[];
  }

  const HOST = "files.example.test";

  function favorite(id: string, username: string, overrides: Partial<Favorite> = {}): Favorite {
    return {
      id,
      name: `${username}@${HOST}`,
      protocol: "sftp",
      host: HOST,
      port: 22,
      username,
      authMethod: "password",
      secretStored: true,
      colorLabel: "none",
      sortOrder: 0,
      createdAt: 0,
      ...overrides,
    };
  }

  const alice = favorite("0f8fad5b-d9cb-469f-a165-70867728950e", "alice", { localPath: "~/Downloads" });
  const bob = favorite("7c9e6679-7425-40de-944b-e07fc1f90ae7", "bob", { localPath: "~/Desktop" });

  function remoteBookmark(fav: Favorite, path: string, patch: Partial<Bookmark> = {}): Bookmark {
    return {
      id: crypto.randomUUID(),
      label: path.split("/").pop() || "/",
      location: "remote",
      path,
      favoriteId: fav.id,
      endpoint: favUtils.connectionIdentityFromFavorite(fav),
      status: "available",
      sortOrder: 0,
      createdAt: 0,
      ...patch,
    };
  }

  function localBookmark(path: string): Bookmark {
    return {
      id: crypto.randomUUID(),
      label: "Local",
      location: "local",
      path,
      status: "available",
      sortOrder: 0,
      createdAt: 0,
    };
  }

  interface Fake {
    connect?: (favoriteId: string) => Promise<{ sessionId: string; initialPath: string; favorite: Favorite }>;
    list?: (sessionId: string, path: string) => Promise<DirListing>;
    saveSession?: (sessionId: string) => Promise<{ favorite: Favorite; created: boolean }>;
    favorites?: () => Favorite[];
    add?: (input: BookmarkInput) => Promise<{ bookmark: Bookmark; created: boolean }>;
    rename?: (id: string, label: string) => Promise<Bookmark>;
    stored?: () => Bookmark[];
  }

  let sessionSeq = 0;

  function install(fake: Fake = {}): Calls {
    const calls: Calls = { connects: [], lists: [], localLists: [], disconnects: [], bookmarkCalls: [], saveSessions: [] };
    const known = [alice, bob];
    const record =
      (name: string) =>
      async (...args: unknown[]): Promise<void> => {
        calls.bookmarkCalls.push([name, ...args]);
      };
    (globalThis as { window?: unknown }).window = {
      crane: {
        favorites: {
          connect: (favoriteId: string) => {
            calls.connects.push(favoriteId);
            if (fake.connect) return fake.connect(favoriteId);
            const fav = known.find((f) => f.id === favoriteId);
            if (!fav) return Promise.reject(new Error("Favorite not found"));
            return Promise.resolve({
              sessionId: `${fav.username}-${++sessionSeq}`,
              initialPath: `/home/${fav.username}`,
              favorite: fav,
            });
          },
          list: async () => (fake.favorites ? fake.favorites() : known),
          saveSession: (sessionId: string) => {
            calls.saveSessions.push(sessionId);
            return fake.saveSession ? fake.saveSession(sessionId) : Promise.reject(new Error("not expected"));
          },
        },
        bookmarks: {
          list: async () => (fake.stored ? fake.stored() : []),
          add: (input: BookmarkInput) => {
            calls.bookmarkCalls.push(["add", input]);
            if (fake.add) return fake.add(input);
            return Promise.resolve({ bookmark: { ...localBookmark(input.path), ...input }, created: true });
          },
          rename: (id: string, label: string) => {
            calls.bookmarkCalls.push(["rename", id, label]);
            return fake.rename ? fake.rename(id, label) : Promise.resolve(localBookmark("/"));
          },
          remove: record("remove"),
          reorder: record("reorder"),
          reassign: record("reassign"),
        },
        sftp: {
          list: (sessionId: string, path: string) => {
            calls.lists.push([sessionId, path]);
            return fake.list ? fake.list(sessionId, path) : Promise.resolve({ path, entries: [], availBytes: null });
          },
          disconnect: async (sessionId: string) => {
            calls.disconnects.push(sessionId);
          },
          cancelConnect: async () => {},
        },
        fs: {
          list: async (path: string) => {
            calls.localLists.push(path);
            return { path, entries: [], availBytes: null };
          },
          homeDir: async () => "/Users/crane",
        },
        folderSize: { invalidate: async () => {} },
      },
    };
    return calls;
  }

  /** Put a connected session for `fav` in a pane, showing `cwd`. */
  async function seedRemote(id: "left" | "right", fav: Favorite, sessionId: string, cwd: string): Promise<void> {
    pane.setBackend(id, {
      kind: "sftp",
      protocol: fav.protocol,
      sessionId,
      host: fav.host,
      username: fav.username,
      favoriteId: fav.id,
      identity: favUtils.connectionIdentityFromFavorite(fav),
      status: "connected",
    });
    expect(await pane.navigate(id, cwd, "replace")).toBe(true);
  }

  async function seedLocal(id: "left" | "right", cwd: string): Promise<void> {
    pane.setBackend(id, { kind: "local" });
    expect(await pane.navigate(id, cwd, "replace")).toBe(true);
  }

  function remoteSession(id: "left" | "right"): string | null {
    const backend = pane.getState().panes[id].backend;
    return backend.kind === "sftp" ? backend.sessionId : null;
  }

  function toasts(): string[] {
    return pane.getState().toasts.map((t) => t.message);
  }

  beforeAll(async () => {
    pane = await import("../src/renderer/src/store/pane.store");
    modal = await import("../src/renderer/src/store/modal.store");
    nav = await import("../src/renderer/src/store/bookmark.store");
    favUtils = await import("../src/shared/favorite/favorite.utils");
  });

  beforeEach(() => {
    install();
    pane.setFavorites([alice, bob]);
    pane.setActive("left");
  });

  afterEach(() => {
    for (const toast of pane.getState().toasts) pane.dismissToast(toast.id);
    pane.closeQuickConnect();
    pane.setReplacePanePrompt(null);
    const attempt = pane.getState().connecting;
    if (attempt) pane.endConnection(attempt.id);
    pane.setBackend("right", { kind: "none" });
    pane.setBackend("left", { kind: "local" });
    pane.setFavorites([]);
    globalThis.window = originalWindow;
  });

  test("two favorites on the same host with different users never cross-route", async () => {
    const calls = install();
    await seedRemote("left", alice, "alice-live", "/home/alice");
    await seedRemote("right", bob, "bob-live", "/home/bob");
    pane.setActive("right");
    calls.lists.length = 0;

    // Alice's bookmark opens in her pane even though Bob's pane is active.
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv/alice-share"))).toBe(true);
    expect(calls.lists).toEqual([["alice-live", "/srv/alice-share"]]);
    expect(pane.getState().panes.left.cwd).toBe("/srv/alice-share");
    expect(pane.getState().panes.right.cwd).toBe("/home/bob");

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/bob-share"))).toBe(true);
    expect(calls.lists).toEqual([
      ["alice-live", "/srv/alice-share"],
      ["bob-live", "/srv/bob-share"],
    ]);
    expect(pane.getState().panes.right.cwd).toBe("/srv/bob-share");
    expect(pane.getState().panes.left.cwd).toBe("/srv/alice-share");
    expect(calls.connects).toEqual([]);
    expect(calls.disconnects).toEqual([]);
  });

  test("a same-host session for another user is never reused, even when its favorite id is stale", async () => {
    install();
    await seedLocal("left", "/Users/crane");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    const state = pane.getState();
    expect(nav.bookmarkReusePane(remoteBookmark(bob, "/home/bob"), state)).toBeNull();
    expect(nav.bookmarkReusePane(remoteBookmark(alice, "/home/alice/x"), state)).toBe("right");

    // A pane still tagged with Bob's favorite id but connected as Alice must not take Bob's bookmark.
    const backend = state.panes.right.backend;
    if (backend.kind !== "sftp") throw new Error("expected a remote pane");
    pane.setBackend("right", { ...backend, favoriteId: bob.id });
    expect(nav.bookmarkReusePane(remoteBookmark(bob, "/home/bob"), pane.getState())).toBeNull();
  });

  test("opening Bob's bookmark while Alice is connected opens Bob's favorite, not Alice's session", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane/work");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");
    calls.lists.length = 0;

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/bob-share"))).toBe(true);
    expect(calls.connects).toEqual([bob.id]);
    expect(calls.lists.every(([sessionId]) => sessionId.startsWith("bob-"))).toBe(true);
    const backend = pane.getState().panes.right.backend;
    expect(backend.kind === "sftp" && backend.username).toBe("bob");
    expect(backend.kind === "sftp" && backend.favoriteId).toBe(bob.id);
    expect(pane.getState().panes.right.cwd).toBe("/srv/bob-share");
    expect(calls.disconnects).toEqual(["alice-live"]);
  });

  test("repeated opens reuse the intended session without reconnecting", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane");
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv/a"))).toBe(true);
    const session = remoteSession("right");
    expect(calls.connects).toEqual([alice.id]);

    expect(await nav.openBookmark(remoteBookmark(alice, "/srv/b"))).toBe(true);
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv/a"))).toBe(true);
    expect(calls.connects).toEqual([alice.id]);
    expect(remoteSession("right")).toBe(session);
    expect(pane.getState().panes.right.history).toEqual(["/srv/a", "/srv/b", "/srv/a"]);
  });

  test("a failed connect keeps the previous pane", async () => {
    install({ connect: () => Promise.reject(new Error("Connection refused")) });
    await seedLocal("left", "/Users/crane/work");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");
    const before = pane.getState().panes.right;

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/bob-share"))).toBe(false);
    const after = pane.getState().panes.right;
    expect(remoteSession("right")).toBe("alice-live");
    expect(after.cwd).toBe(before.cwd);
    expect(after.history).toEqual(before.history);
    expect(after.error).toBeNull();
    expect(pane.getState().connecting).toBeNull();
    expect(toasts().some((m) => m.includes("Connection refused"))).toBe(true);
  });

  test("ENOSECRET keeps the previous pane and asks for the password", async () => {
    const calls = install({ connect: () => Promise.reject(new Error(favUtils.MISSING_SECRET_MESSAGES.password)) });
    await seedLocal("left", "/Users/crane/work");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/bob-share"))).toBe(false);
    expect(remoteSession("right")).toBe("alice-live");
    expect(pane.getState().panes.right.cwd).toBe("/home/alice");
    expect(calls.disconnects).toEqual([]);
    expect(pane.getState().quickConnectOpen).toBe(true);
    expect(pane.getState().quickConnectPrefill?.id).toBe(bob.id);
    expect(pane.getState().quickConnectPane).toBe("right");
  });

  test("a missing folder on a new connection keeps the previous pane and closes the new session", async () => {
    const calls = install({
      list: (sessionId, path) =>
        sessionId.startsWith("bob-")
          ? Promise.reject(new Error("No such file"))
          : Promise.resolve({ path, entries: [], availBytes: null }),
    });
    await seedLocal("left", "/Users/crane/work");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/gone"))).toBe(false);
    expect(remoteSession("right")).toBe("alice-live");
    expect(pane.getState().panes.right.cwd).toBe("/home/alice");
    expect(calls.disconnects).toHaveLength(1);
    expect(calls.disconnects[0]).toStartWith("bob-");
    expect(toasts().some((m) => m.includes("/srv/gone") && m.includes("No such file"))).toBe(true);
  });

  test("a favorite whose identity changed during connect is dropped before it replaces the pane", async () => {
    const changed = { ...bob, username: "mallory" };
    const calls = install({
      connect: async () => ({ sessionId: "mallory-1", initialPath: "/home/mallory", favorite: changed }),
    });
    await seedLocal("left", "/Users/crane/work");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");

    expect(await nav.openBookmark(remoteBookmark(bob, "/srv/bob-share"))).toBe(false);
    expect(remoteSession("right")).toBe("alice-live");
    expect(calls.disconnects).toEqual(["mallory-1"]);
    expect(calls.lists.some(([sessionId]) => sessionId === "mallory-1")).toBe(false);
  });

  test("the other pane stays unchanged: no favorite startup local path, no relisting", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane/work");
    pane.toggleSelect("left", "keep.txt");
    const left = pane.getState().panes.left;
    calls.localLists.length = 0;

    expect(await nav.openBookmark(remoteBookmark(alice, "/srv/project"))).toBe(true);
    expect(pane.getState().panes.left).toBe(left);
    expect(calls.localLists).toEqual([]);
    const right = pane.getState().panes.right;
    expect(right.cwd).toBe("/srv/project");
    expect(right.history).toEqual(["/srv/project"]);
    // The favorite's startup directory is never listed.
    expect(calls.lists.map(([, path]) => path)).toEqual(["/srv/project"]);
    expect(pane.getState().active).toBe("right");
  });

  test("a bookmark that is not available never connects", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane");
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv", { status: "identityChanged" }))).toBe(false);
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv", { status: "favoriteMissing" }))).toBe(false);
    pane.setFavorites([bob]);
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv"))).toBe(false);
    expect(calls.connects).toEqual([]);
    expect(pane.getState().panes.right.backend.kind).toBe("none");
    expect(toasts().length).toBeGreaterThan(0);
  });

  test("a local bookmark follows local routing and is blocked, without disconnecting, when both panes are remote", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    pane.setActive("right");
    expect(nav.canOpenLocalBookmark()).toBe(true);
    expect(await nav.openBookmark(localBookmark("/Users/crane/Documents"))).toBe(true);
    expect(pane.getState().panes.left.cwd).toBe("/Users/crane/Documents");
    expect(pane.getState().panes.right.cwd).toBe("/home/alice");

    await seedRemote("left", bob, "bob-live", "/home/bob");
    expect(nav.canOpenLocalBookmark()).toBe(false);
    expect(await nav.openBookmark(localBookmark("/Users/crane/Documents"))).toBe(false);
    expect(pane.getState().replacePanePrompt).toBeNull();
    expect(calls.disconnects).toEqual([]);
    expect(remoteSession("left")).toBe("bob-live");
    expect(remoteSession("right")).toBe("alice-live");
    expect(toasts().some((m) => m.includes("Disconnect"))).toBe(true);
  });
  // ── Bookmark interface (Step 3) ──────────────────────────────────────────

  function createRequest(paneId: "left" | "right"): Extract<BookmarkDialogRequest, { mode: "create" }> {
    const result = nav.bookmarkRequestForPane(paneId);
    if (!("request" in result) || result.request.mode !== "create") throw new Error("expected a create request");
    return result.request;
  }

  test("bookmarking a pane names its folder, connection and default label", async () => {
    await seedLocal("left", "/Users/crane/Projects");
    expect(createRequest("left")).toEqual({
      mode: "create",
      paneId: "left",
      location: "local",
      path: "/Users/crane/Projects",
      defaultLabel: "Projects",
    });
    await seedRemote("right", bob, "bob-live", "/srv/www");
    expect(createRequest("right")).toMatchObject({
      location: "remote",
      path: "/srv/www",
      sessionId: "bob-live",
      favoriteId: bob.id,
      defaultLabel: "www",
    });
    await seedRemote("right", bob, "bob-live", "/");
    expect(createRequest("right").defaultLabel).toBe(bob.name);
  });

  test("a pane without a folder or a live connection explains why it cannot be bookmarked", () => {
    pane.setBackend("right", { kind: "none" });
    expect(nav.bookmarkRequestForPane("right")).toEqual({ reason: "Connect to a server first" });
    pane.setBackend(
      "right",
      {
        kind: "sftp",
        protocol: "sftp",
        sessionId: "gone",
        host: HOST,
        username: "alice",
        identity: favUtils.connectionIdentityFromFavorite(alice),
        status: "disconnected",
      },
      { path: "/srv", entries: [], availBytes: null },
    );
    expect(nav.bookmarkRequestForPane("right")).toEqual({ reason: "Reconnect to bookmark this folder" });
    nav.requestBookmarkPane("right");
    expect(pane.getState().bookmarkDialog).toBeNull();
    expect(toasts()).toContain("Reconnect to bookmark this folder");
  });

  test("an unsaved session's request carries no favorite; a stale link falls back to a matching favorite", async () => {
    await seedRemote("right", alice, "alice-live", "/srv");
    pane.setFavorites([bob]);
    expect(createRequest("right").favoriteId).toBeUndefined();
    const relinked = { ...alice, id: "4b0b1e1c-8a1e-4d55-9a54-6c1f4b2d9e01" };
    pane.setFavorites([relinked, bob]);
    expect(createRequest("right").favoriteId).toBe(relinked.id);
  });

  test("the dialog counts as a modal: bookmarks do not open behind it", async () => {
    const calls = install();
    await seedLocal("left", "/Users/crane");
    nav.requestBookmarkPane("left");
    expect(pane.getState().bookmarkDialog).toMatchObject({ mode: "create", location: "local" });
    expect(modal.isModalOpen()).toBe(true);
    expect(await nav.openBookmark(remoteBookmark(alice, "/srv"))).toBe(false);
    expect(calls.connects).toEqual([]);
    pane.setBookmarkDialog(null);
    expect(modal.isModalOpen()).toBe(false);
  });

  test("saving a local bookmark adds it and reports a duplicate by its existing name", async () => {
    let created = true;
    const calls = install({
      add: async (input) => ({ bookmark: { ...localBookmark(input.path), label: created ? input.label : "Old" }, created }),
    });
    await seedLocal("left", "/Users/crane/Projects");
    expect(await nav.saveNewBookmark(createRequest("left"), "Work")).toBeNull();
    expect(calls.bookmarkCalls).toEqual([["add", { label: "Work", location: "local", path: "/Users/crane/Projects" }]]);
    expect(toasts()).toContain("Bookmarked “Work”");
    created = false;
    expect(await nav.saveNewBookmark(createRequest("left"), "Again")).toBeNull();
    expect(toasts()).toContain("Already bookmarked as “Old”");
  });

  test("an unsaved connection is added to Favorites first, then bookmarked through that favorite", async () => {
    const saved = { ...alice, id: "9d3c2b1a-0f4e-4c5d-8b6a-7e8f9a0b1c2d" };
    let favs: Favorite[] = [bob];
    const calls = install({
      favorites: () => favs,
      saveSession: async () => {
        favs = [bob, saved];
        return { favorite: saved, created: true };
      },
    });
    pane.setFavorites(favs);
    await seedRemote("right", alice, "alice-live", "/srv/www");
    const request = createRequest("right");
    expect(request.favoriteId).toBeUndefined();
    expect(await nav.saveNewBookmark(request, "Site")).toBeNull();
    expect(calls.saveSessions).toEqual(["alice-live"]);
    expect(calls.bookmarkCalls).toEqual([
      ["add", { label: "Site", location: "remote", path: "/srv/www", favoriteId: saved.id }],
    ]);
  });

  test("a failed favorite save creates no bookmark", async () => {
    const calls = install({ saveSession: async () => Promise.reject(new Error("keychain locked")) });
    pane.setFavorites([bob]);
    await seedRemote("right", alice, "alice-live", "/srv/www");
    const error = await nav.saveNewBookmark(createRequest("right"), "Site");
    expect(error).toBe("Couldn’t add this connection to Favorites.");
    expect(calls.bookmarkCalls).toEqual([]);
  });

  test("a request whose session closed while the dialog was open saves nothing", async () => {
    const calls = install();
    await seedRemote("right", alice, "alice-live", "/srv/www");
    const request = createRequest("right");
    await seedRemote("right", alice, "alice-next", "/srv/www");
    expect(await nav.saveNewBookmark(request, "Site")).toContain("has closed");
    expect(calls.bookmarkCalls).toEqual([]);
    expect(calls.saveSessions).toEqual([]);
  });

  test("editing renames only when the label changed and reassigns only when asked or needed", async () => {
    const calls = install();
    const mark = remoteBookmark(alice, "/srv", { label: "Srv" });
    expect(await nav.saveBookmarkEdit(mark, "Srv", alice.id)).toBeNull();
    expect(calls.bookmarkCalls).toEqual([]);
    expect(await nav.saveBookmarkEdit(mark, "Server", alice.id)).toBeNull();
    expect(calls.bookmarkCalls).toEqual([["rename", mark.id, "Server"]]);
    calls.bookmarkCalls.length = 0;
    expect(await nav.saveBookmarkEdit({ ...mark, status: "identityChanged" }, "Srv", alice.id)).toBeNull();
    expect(calls.bookmarkCalls).toEqual([["reassign", mark.id, alice.id]]);
    calls.bookmarkCalls.length = 0;
    expect(await nav.saveBookmarkEdit(mark, "Srv", bob.id)).toBeNull();
    expect(calls.bookmarkCalls).toEqual([["reassign", mark.id, bob.id]]);
  });

  test("an edit error comes back for the dialog instead of closing it", async () => {
    install({ rename: async () => Promise.reject(new Error("Bookmark name must be 1–255 printable characters")) });
    const mark = remoteBookmark(alice, "/srv", { label: "Srv" });
    expect(await nav.saveBookmarkEdit(mark, "\u0007", alice.id)).toBe("Bookmark name must be 1–255 printable characters");
  });

  test("removing a bookmark removes only the bookmark", async () => {
    const calls = install();
    await nav.removeBookmark(remoteBookmark(alice, "/srv", { label: "Srv" }));
    expect(calls.bookmarkCalls.map(([name]) => name)).toEqual(["remove"]);
    expect(calls.disconnects).toEqual([]);
    expect(toasts()).toContain("Removed bookmark “Srv”");
  });

  test("moving a bookmark saves the swapped order and stops at either end", async () => {
    const marks = [localBookmark("/a"), localBookmark("/b"), localBookmark("/c")];
    const calls = install({ stored: () => marks });
    pane.setBookmarks(marks);
    expect(await nav.moveBookmark(marks[0].id, -1)).toBe(false);
    expect(await nav.moveBookmark(marks[2].id, 1)).toBe(false);
    expect(calls.bookmarkCalls).toEqual([]);
    expect(await nav.moveBookmark(marks[1].id, -1)).toBe(true);
    expect(calls.bookmarkCalls).toEqual([["reorder", [marks[1].id, marks[0].id, marks[2].id]]]);
    pane.setBookmarks([]);
  });

  test("a bookmark's hint names the pane it opens in and the server it would replace", async () => {
    await seedLocal("left", "/Users/crane");
    await seedRemote("right", alice, "alice-live", "/home/alice");
    expect(nav.bookmarkOpenHint(remoteBookmark(alice, "/srv"))).toBe("Opens in the right pane");
    pane.setActive("right");
    expect(nav.bookmarkOpenHint(remoteBookmark(bob, "/srv"))).toBe(`Connects in the right pane, replacing ${HOST}`);
    expect(nav.bookmarkOpenHint(localBookmark("/Users/crane"))).toBeNull();
    expect(nav.isBookmarkCurrent(remoteBookmark(alice, "/home/alice"))).toBe(true);
    expect(nav.isBookmarkCurrent(remoteBookmark(bob, "/home/alice"))).toBe(false);
    await seedRemote("left", bob, "bob-live", "/home/bob");
    expect(nav.bookmarkOpenHint(localBookmark("/Users/crane"))).toBe(
      `Disconnect a server to open folders on ${platform.computer}`,
    );
  });
});

describe("bookmark row helpers", () => {
  let utils: typeof import("../src/renderer/src/lib/bookmark.utils");
  beforeAll(async () => {
    utils = await import("../src/renderer/src/lib/bookmark.utils");
  });

  const base: Bookmark = {
    id: "a",
    label: "Srv",
    location: "remote",
    path: "/srv",
    favoriteId: "fav",
    endpoint: { protocol: "sftp", host: "files.example.test", port: 2222, username: "alice" },
    status: "available",
    sortOrder: 1,
    createdAt: 0,
  };

  test("default labels use the last folder name, or the root's name at /", () => {
    expect(utils.defaultBookmarkLabel("/Users/me/Projects/", "Macintosh HD")).toBe("Projects");
    expect(utils.defaultBookmarkLabel("/", "Macintosh HD")).toBe("Macintosh HD");
  });

  test("connection names prefer the favorite, then the saved endpoint, and never show secrets", () => {
    const fav = { id: "fav", name: "Files" } as Favorite;
    expect(utils.bookmarkConnectionName({ ...base, location: "local" }, [])).toBe(platform.computerLabel);
    expect(utils.bookmarkConnectionName(base, [fav])).toBe("Files");
    expect(utils.bookmarkConnectionName(base, [])).toBe("SFTP alice@files.example.test:2222");
    expect(
      utils.endpointText({
        protocol: "s3",
        host: "s3.test",
        port: 443,
        username: "",
        s3: { region: "us-east-1", bucket: "photos" },
      }),
    ).toBe("S3 photos");
    expect(utils.bookmarkConnectionName({ ...base, endpoint: undefined }, [])).toBe("Deleted favorite");
  });

  test("only unavailable bookmarks report a problem", () => {
    expect(utils.bookmarkProblem(base)).toBeNull();
    expect(utils.bookmarkProblem({ ...base, status: "favoriteMissing" })).toContain("deleted");
    expect(utils.bookmarkProblem({ ...base, status: "identityChanged" })).toContain("Reassign");
  });

  test("keyboard moves and drops produce a new order or null when nothing changes", () => {
    expect(utils.moveBookmarkIds(["a", "b", "c"], "c", -1)).toEqual(["a", "c", "b"]);
    expect(utils.moveBookmarkIds(["a", "b", "c"], "a", -1)).toBeNull();
    expect(utils.moveBookmarkIds(["a", "b", "c"], "x", 1)).toBeNull();
    expect(utils.dropBookmarkIds(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(utils.dropBookmarkIds(["a", "b", "c"], 0, 2)).toEqual(["b", "a", "c"]);
    expect(utils.dropBookmarkIds(["a", "b", "c"], 0, 1)).toBeNull();
    expect(utils.dropBookmarkIds(["a", "b", "c"], 1, 1)).toBeNull();
  });
});
