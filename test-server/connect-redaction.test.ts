import { SessionManager, redactConnectError } from "../src/main/services/sftp/session-manager";
import { describe, expect, test } from "bun:test";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { normalizeS3Error } from "../src/main/services/s3/s3-client";

describe("redactConnectError", () => {
  test("removes submitted S3 secrets from an upstream error", () => {
    const profile: ConnectProfile = {
      protocol: "s3",
      host: "s3.example.com",
      port: 443,
      username: "AKIAEXAMPLE",
      auth: { method: "s3", secretAccessKey: "SYNTHETIC-SECRET", sessionToken: "SYNTHETIC-TOKEN" },
      s3: { region: "us-east-1", bucket: "my-bucket" },
    };
    const upstream = Object.assign(new Error("Rejected SYNTHETIC-SECRET with SYNTHETIC-TOKEN"), {
      name: "AccessDenied",
    });
    const normalized = normalizeS3Error(upstream);
    expect(normalized.message).toContain("SYNTHETIC-SECRET");

    const redacted = redactConnectError(normalized, profile) as Error;
    expect(redacted.message).not.toContain("SYNTHETIC-SECRET");
    expect(redacted.message).not.toContain("SYNTHETIC-TOKEN");
    expect(redacted.message).toContain("[redacted]");
    expect((redacted as NodeJS.ErrnoException).code).toBe("EACCES");
  });

  test("redacts before a connect error leaves the manager", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    const profile: ConnectProfile = {
      protocol: "s3",
      host: "s3.example.com",
      port: 443,
      username: "AKIAEXAMPLE",
      auth: { method: "s3", secretAccessKey: "SYNTHETIC-SECRET", sessionToken: "SYNTHETIC-TOKEN" },
      s3: { region: "us-east-1", bucket: "my-bucket" },
    };
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw new Error("Upstream rejected SYNTHETIC-SECRET and SYNTHETIC-TOKEN");
    };

    const error = await manager.connect(profile).then(
      () => null,
      (err: Error) => err,
    );
    expect(error?.message).not.toContain("SYNTHETIC-SECRET");
    expect(error?.message).not.toContain("SYNTHETIC-TOKEN");
    expect(error?.message).toContain("[redacted]");
  });

  test("removes SSH passwords and key passphrases", () => {
    const passwordProfile: ConnectProfile = {
      host: "files.example.com",
      port: 22,
      username: "deploy",
      auth: { method: "password", password: "PASSWORD-123" },
    };
    const keyProfile: ConnectProfile = {
      host: "files.example.com",
      port: 22,
      username: "deploy",
      auth: { method: "key", keyPath: "/tmp/key", passphrase: "PASSPHRASE-456" },
    };

    const passwordError = redactConnectError(new Error("Rejected PASSWORD-123"), passwordProfile) as Error;
    const keyError = redactConnectError(new Error("Rejected PASSPHRASE-456"), keyProfile) as Error;
    expect(passwordError.message).toBe("Rejected [redacted]");
    expect(keyError.message).toBe("Rejected [redacted]");
  });
});
