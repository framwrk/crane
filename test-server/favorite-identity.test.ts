import { describe, expect, test } from "bun:test";
import { favoriteMatchesProfile, isMissingSecretError } from "../src/shared/favorite/favorite.utils";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import type { Favorite } from "../src/shared/favorite/favorite.types";

const favorite = (overrides: Partial<Favorite> = {}): Favorite => ({
  id: "favorite-1",
  name: "Test favorite",
  protocol: "sftp",
  host: "127.0.0.1",
  port: 2222,
  username: "crane",
  authMethod: "password",
  secretStored: false,
  colorLabel: "none",
  sortOrder: 0,
  createdAt: 0,
  ...overrides,
});

const profile = (overrides: Partial<ConnectProfile> = {}): ConnectProfile => ({
  protocol: "sftp",
  host: "127.0.0.1",
  port: 2222,
  username: "crane",
  auth: { method: "password", password: "supplied-later" },
  ...overrides,
});

describe("favoriteMatchesProfile", () => {
  test("matches the same SSH identity with a supplied secret", () => {
    expect(favoriteMatchesProfile(favorite(), profile())).toBe(true);
  });

  test("rejects a different port, protocol, host or username", () => {
    expect(favoriteMatchesProfile(favorite(), profile({ port: 2223 }))).toBe(false);
    expect(favoriteMatchesProfile(favorite(), profile({ protocol: "ftp" }))).toBe(false);
    expect(favoriteMatchesProfile(favorite(), profile({ host: "example.com" }))).toBe(false);
    expect(favoriteMatchesProfile(favorite(), profile({ username: "other" }))).toBe(false);
  });

  test("matches SMB only with the same share and domain", () => {
    const smb = favorite({ protocol: "smb", smbShare: "media", smbDomain: "WORK" });
    expect(favoriteMatchesProfile(smb, profile({ protocol: "smb", smb: { share: "media", domain: "WORK" } }))).toBe(true);
    expect(favoriteMatchesProfile(smb, profile({ protocol: "smb", smb: { share: "other", domain: "WORK" } }))).toBe(false);
    expect(favoriteMatchesProfile(smb, profile({ protocol: "smb", smb: { share: "media", domain: "HOME" } }))).toBe(false);
  });

  test("matches S3 only with the same bucket, endpoint and region", () => {
    const s3 = favorite({
      protocol: "s3",
      host: "bucket",
      port: 443,
      username: "AKIAEXAMPLE",
      s3Bucket: "bucket",
      s3Endpoint: "https://s3.example.com",
      s3Region: "us-east-1",
    });
    const same = profile({
      protocol: "s3",
      host: "bucket",
      port: 443,
      username: "AKIAEXAMPLE",
      auth: { method: "s3", secretAccessKey: "supplied-later" },
      s3: { bucket: "bucket", endpoint: "https://s3.example.com", region: "us-east-1" },
    });
    expect(favoriteMatchesProfile(s3, same)).toBe(true);
    expect(
      favoriteMatchesProfile(s3, { ...same, s3: { bucket: "other", endpoint: "https://s3.example.com", region: "us-east-1" } }),
    ).toBe(false);
    expect(
      favoriteMatchesProfile(s3, {
        ...same,
        s3: { bucket: "bucket", endpoint: "https://other.example.com", region: "us-east-1" },
      }),
    ).toBe(false);
    expect(
      favoriteMatchesProfile(s3, {
        ...same,
        s3: { bucket: "bucket", endpoint: "https://s3.example.com", region: "eu-west-1" },
      }),
    ).toBe(false);
  });

  test("matches WebDAV only with the same root", () => {
    const dav = favorite({ protocol: "webdavs", webdavRoot: "/dav/files/crane" });
    expect(favoriteMatchesProfile(dav, profile({ protocol: "webdavs", webdav: { root: "/dav/files/crane" } }))).toBe(true);
    expect(favoriteMatchesProfile(dav, profile({ protocol: "webdavs", webdav: { root: "/dav/files/other" } }))).toBe(false);
  });
});

describe("isMissingSecretError", () => {
  test("recognizes the code even when the bridge preserves it", () => {
    expect(isMissingSecretError(Object.assign(new Error("anything"), { code: "ENOSECRET" }))).toBe(true);
  });

  test("recognizes the app-owned messages when the code is dropped", () => {
    expect(isMissingSecretError(new Error("No stored password for this favorite"))).toBe(true);
    expect(isMissingSecretError(new Error("Enter S3 credentials for this favorite"))).toBe(true);
    expect(isMissingSecretError(new Error("Favorite has no private key path"))).toBe(true);
  });

  test("does not treat an unrelated failure as a missing secret", () => {
    expect(isMissingSecretError(new Error("Connection refused"))).toBe(false);
    expect(isMissingSecretError(null)).toBe(false);
  });
});
