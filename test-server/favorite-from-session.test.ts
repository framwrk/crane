import type { Favorite, FavoriteSecret } from "../src/shared/favorite/favorite.types";
import { afterAll, beforeAll, beforeEach, expect, mock, setSystemTime, test } from "bun:test";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import Database from "better-sqlite3";

let db: Database.Database;
let store: typeof import("../src/main/services/favorite-store.service");
let fromSession: typeof import("../src/main/services/favorite-from-session");
let utils: typeof import("../src/shared/favorite/favorite.utils");
const secrets = new Map<string, string>();
let keychainDown = false;

beforeAll(async () => {
  db = new Database(":memory:");
  const { initializeDatabase } = await import("../src/main/services/database-schema");
  initializeDatabase(db);
  mock.module("../src/main/services/database", () => ({ getDb: () => db }));
  mock.module("../src/main/services/secrets", () => ({
    storeSecret: (id: string, secret: string) => {
      if (keychainDown) throw new Error("Keychain encryption is unavailable; secret was not saved");
      secrets.set(id, secret);
    },
    readSecret: (id: string) => secrets.get(id) ?? null,
    deleteSecret: (id: string) => secrets.delete(id),
  }));
  store = await import("../src/main/services/favorite-store.service");
  fromSession = await import("../src/main/services/favorite-from-session");
  utils = await import("../src/shared/favorite/favorite.utils");
});

afterAll(() => {
  db.close();
  mock.restore();
});

beforeEach(() => {
  keychainDown = false;
});

function profile(overrides: Partial<ConnectProfile> = {}): ConnectProfile {
  return {
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    auth: { method: "password", password: "hunter2" },
    ...overrides,
  };
}

const ROUND_TRIPS: Array<{ name: string; profile: ConnectProfile; secret: FavoriteSecret | undefined; secretStored: boolean }> =
  [
    {
      name: "SFTP password",
      profile: profile({ remotePath: "/srv/data", tlsRejectUnauthorized: undefined }),
      secret: "hunter2",
      secretStored: true,
    },
    {
      name: "SCP key with a passphrase",
      profile: profile({
        protocol: "scp",
        auth: { method: "key", keyPath: "~/.ssh/id_ed25519", passphrase: "unlock-me" },
        remotePath: "/var/log",
      }),
      secret: "unlock-me",
      secretStored: true,
    },
    {
      name: "SCP key without a passphrase",
      profile: profile({ protocol: "scp", auth: { method: "key", keyPath: "/keys/id_ed25519" } }),
      secret: undefined,
      secretStored: false,
    },
    {
      name: "SCP agent",
      profile: profile({ protocol: "scp", auth: { method: "agent" } }),
      secret: undefined,
      secretStored: false,
    },
    {
      name: "FTP password",
      profile: profile({ protocol: "ftp", port: 21, remotePath: "/pub" }),
      secret: "hunter2",
      secretStored: true,
    },
    {
      name: "FTPS with the certificate check relaxed",
      profile: profile({ protocol: "ftps", port: 21, tlsRejectUnauthorized: false }),
      secret: "hunter2",
      secretStored: true,
    },
    {
      name: "SMB with a domain",
      profile: profile({
        protocol: "smb",
        port: 445,
        smb: { share: "Media", domain: "WORKGROUP" },
      }),
      secret: "hunter2",
      secretStored: true,
    },
    {
      name: "WebDAVS with a root",
      profile: profile({ protocol: "webdavs", port: 443, webdav: { root: "/remote.php/dav/files/crane" } }),
      secret: "hunter2",
      secretStored: true,
    },
    {
      name: "S3 on AWS",
      profile: profile({
        protocol: "s3",
        host: "s3.us-east-1.amazonaws.com",
        port: 443,
        username: "AKIAEXAMPLE",
        auth: { method: "s3", secretAccessKey: "s3-secret", sessionToken: "temporary-token" },
        s3: { region: "us-east-1", bucket: "photos" },
        remotePath: "albums/",
      }),
      secret: { secretAccessKey: "s3-secret", sessionToken: "temporary-token" },
      secretStored: true,
    },
    {
      name: "S3 with a custom endpoint",
      profile: profile({
        protocol: "s3",
        host: "minio.test:9000",
        port: 443,
        username: "minio-key",
        auth: { method: "s3", secretAccessKey: "minio-secret" },
        s3: {
          endpoint: "https://minio.test:9000",
          region: "us-east-1",
          bucket: "archive",
          forcePathStyle: true,
        },
      }),
      secret: { secretAccessKey: "minio-secret" },
      secretStored: true,
    },
    {
      name: "S3 on the Google Cloud Storage preset",
      profile: profile({
        protocol: "s3",
        host: "storage.googleapis.com",
        port: 443,
        username: "GOOGEXAMPLE",
        auth: { method: "s3", secretAccessKey: "gcs-secret" },
        s3: { preset: "gcs", endpoint: "https://storage.googleapis.com", region: "auto", bucket: "bucket-name" },
      }),
      secret: { secretAccessKey: "gcs-secret" },
      secretStored: true,
    },
  ];

test("U1: the default favorite input follows the plan for every protocol", () => {
  const sftp = utils.favoriteInputFromProfile(profile({ remotePath: "/srv" }), "  ~/Downloads  ");
  expect(sftp).toMatchObject({
    name: "crane@example.test",
    protocol: "sftp",
    host: "example.test",
    port: 22,
    username: "crane",
    authMethod: "password",
    remotePath: "/srv",
    localPath: "~/Downloads",
    colorLabel: "none",
  });
  expect(sftp).not.toHaveProperty("note");
  expect(JSON.stringify(sftp)).not.toContain("hunter2");

  const key = utils.favoriteInputFromProfile(
    profile({ protocol: "scp", auth: { method: "key", keyPath: "~/.ssh/id_ed25519", passphrase: "x" } }),
  );
  expect(key).toMatchObject({ name: "crane@example.test", authMethod: "key", privateKeyPath: "~/.ssh/id_ed25519" });
  expect(key.localPath).toBeUndefined();

  const agent = utils.favoriteInputFromProfile(profile({ protocol: "scp", auth: { method: "agent" } }));
  expect(agent.authMethod).toBe("agent");
  expect(agent).not.toHaveProperty("privateKeyPath");

  const ftps = utils.favoriteInputFromProfile(profile({ protocol: "ftps", tlsRejectUnauthorized: false }));
  expect(ftps.tlsRejectUnauthorized).toBe(false);

  const smb = utils.favoriteInputFromProfile(
    profile({ protocol: "smb", port: 445, smb: { share: "Media", domain: "WORKGROUP" } }),
  );
  expect(smb).toMatchObject({ smbShare: "Media", smbDomain: "WORKGROUP" });

  const webdav = utils.favoriteInputFromProfile(profile({ protocol: "webdavs", webdav: { root: "/dav" } }));
  expect(webdav.webdavRoot).toBe("/dav");

  const aws = utils.favoriteInputFromProfile(
    profile({
      protocol: "s3",
      username: "AKIA",
      s3: { region: "us-east-1", bucket: "photos" },
    }),
  );
  expect(aws).toMatchObject({
    name: "photos (AWS)",
    protocol: "s3",
    authMethod: "s3",
    s3Region: "us-east-1",
    s3Bucket: "photos",
    port: 22,
  });

  const custom = utils.favoriteInputFromProfile(
    profile({
      protocol: "s3",
      s3: { endpoint: "https://minio.test:9000", region: "us-east-1", bucket: "archive" },
    }),
  );
  expect(custom.name).toBe("archive (minio.test:9000)");
  expect(custom.s3Endpoint).toBe("https://minio.test:9000");

  // The connection form records the preset's derived endpoint in the profile.
  const gcs = utils.favoriteInputFromProfile(
    profile({
      protocol: "s3",
      s3: { preset: "gcs", endpoint: "https://storage.googleapis.com", region: "auto", bucket: "bucket-name" },
    }),
  );
  expect(gcs.name).toBe("bucket-name (Google Cloud Storage)");
  expect(gcs.s3Endpoint).toBe("https://storage.googleapis.com");
  expect(gcs.s3Preset).toBe("gcs");
});

test("U2: the secret follows the auth method and never invents one", () => {
  expect(fromSession.favoriteSecretFromAuth({ method: "password", password: "pw" })).toBe("pw");
  expect(fromSession.favoriteSecretFromAuth({ method: "password", password: "" })).toBe("");
  expect(fromSession.favoriteSecretFromAuth({ method: "key", keyPath: "/k", passphrase: "pp" })).toBe("pp");
  expect(fromSession.favoriteSecretFromAuth({ method: "key", keyPath: "/k" })).toBeUndefined();
  expect(fromSession.favoriteSecretFromAuth({ method: "agent" })).toBeUndefined();
  expect(fromSession.favoriteSecretFromAuth({ method: "s3", secretAccessKey: "ak", sessionToken: "token" })).toEqual({
    secretAccessKey: "ak",
    sessionToken: "token",
  });
  expect(fromSession.favoriteSecretFromAuth({ method: "s3", secretAccessKey: "ak" })).toEqual({
    secretAccessKey: "ak",
  });
});

test("U3: every protocol round-trips through the store and still matches by favoriteMatchesProfile", () => {
  for (const row of ROUND_TRIPS) {
    const saved = store.saveFavorite(
      utils.favoriteInputFromProfile(row.profile, row.profile.remotePath ? undefined : "/tmp/start"),
      fromSession.favoriteSecretFromAuth(row.profile.auth),
    );
    expect(utils.favoriteMatchesProfile(saved, row.profile)).toBe(true);

    const reread = store.getFavorite(saved.id) as Favorite;
    expect(utils.favoriteMatchesProfile(reread, row.profile)).toBe(true);
    expect(reread.secretStored).toBe(row.secretStored);
    if (row.secret !== undefined && typeof row.secret === "string") {
      expect(secrets.get(saved.id)).toBe(row.secret);
    }
    if (typeof row.secret === "object") {
      // The stored blob adds a format version beside the credential.
      expect(JSON.parse(secrets.get(saved.id) ?? "null")).toMatchObject(row.secret);
    }
    if (row.secret === undefined) expect(secrets.has(saved.id)).toBe(false);

    // No row column carries the secret.
    if (row.secret !== undefined) {
      const rows = db.prepare("SELECT * FROM favorites").all() as Array<Record<string, unknown>>;
      const text = JSON.stringify(rows);
      const values = typeof row.secret === "string" ? [row.secret] : Object.values(row.secret);
      for (const value of values) expect(text).not.toContain(String(value));
    }
  }
});

test("U4: a second save for the same connection creates nothing", () => {
  const live = profile({ host: "once.test", username: "once" });
  // The sidebar orders by created_at; pin the clock so the new row cannot tie
  // with a Favorite saved earlier in this file within the same millisecond.
  setSystemTime(new Date("2100-01-01T00:00:00.000Z"));
  try {
    const first = fromSession.saveSessionAsFavorite(live, "/tmp/a");
    expect(first.created).toBe(true);
    // A new Favorite sorts to the top of the sidebar, like Save as Favorite.
    expect(store.listFavorites()[0]?.id).toBe(first.favorite.id);
    const before = (db.prepare("SELECT COUNT(*) AS n FROM favorites").get() as { n: number }).n;

    const second = fromSession.saveSessionAsFavorite(live, "/tmp/b");
    expect(second.created).toBe(false);
    expect(second.favorite.id).toBe(first.favorite.id);
    const after = (db.prepare("SELECT COUNT(*) AS n FROM favorites").get() as { n: number }).n;
    expect(after).toBe(before);
  } finally {
    setSystemTime();
  }
});

test("U4b: the typed local start folder is saved, and an absent one is dropped", () => {
  const live = profile({ host: "local-path.test" });
  const withLocal = fromSession.saveSessionAsFavorite(live, "  /Users/crane/Box  ");
  expect(withLocal.favorite.localPath).toBe("/Users/crane/Box");

  const other = profile({ host: "no-local.test" });
  const noLocal = fromSession.saveSessionAsFavorite(other, 42);
  expect(noLocal.favorite.localPath).toBeUndefined();
});

test("U5: a Keychain failure leaves no row behind", () => {
  const live = profile({ host: "no-keychain.test" });
  const before = (db.prepare("SELECT COUNT(*) AS n FROM favorites").get() as { n: number }).n;
  keychainDown = true;
  expect(() => fromSession.saveSessionAsFavorite(live, undefined)).toThrow("Keychain encryption is unavailable");
  const after = (db.prepare("SELECT COUNT(*) AS n FROM favorites").get() as { n: number }).n;
  expect(after).toBe(before);
  expect(store.listFavorites().some((favorite) => favorite.host === "no-keychain.test")).toBe(false);
});

test("U7: favoriteMatchesProfile accepts a bare identity with no auth", () => {
  const saved = store.saveFavorite(utils.favoriteInputFromProfile(profile({ host: "identity.test", port: 2200 })), "pw");
  expect(utils.favoriteMatchesProfile(saved, { protocol: "sftp", host: "identity.test", port: 2200, username: "crane" })).toBe(
    true,
  );
});
