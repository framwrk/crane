import { ConnectionCancelledError, SSH_AUTH_EXHAUSTED_CODE, SSH_AUTH_EXHAUSTED_MESSAGE } from "../src/shared/sftp/sftp-errors";
import { S3_PUBLIC_MESSAGES, publicS3Error, s3Error } from "../src/main/services/s3/s3-client";
import { SessionManager, redactConnectError } from "../src/main/services/sftp/session-manager";
import { describe, expect, test } from "bun:test";
import type { ConnectProfile } from "../src/shared/sftp/sftp.types";
import { RemoteFiles } from "../src/main/services/remote-files/remote-files";
import { connectionError } from "../src/main/services/ssh/ssh-connection";

const ACCESS_KEY = "AKIAIOSFODNN7EXAMPLE";
const SECRET = "SYNTHETIC-SECRET";
const TOKEN = "session/token+value==";

function s3Profile(): ConnectProfile {
  return {
    protocol: "s3",
    host: "s3.example.com",
    port: 443,
    username: ACCESS_KEY,
    auth: { method: "s3", secretAccessKey: SECRET, sessionToken: TOKEN },
    s3: { region: "us-east-1", bucket: "my-bucket" },
  };
}

function upstream(name: string, message: string, code?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { name, ...(code ? { code } : {}) });
}

function caught(promise: Promise<unknown>): Promise<Error & NodeJS.ErrnoException> {
  return promise.then(
    () => {
      throw new Error("Expected the operation to fail");
    },
    (err: Error & NodeJS.ErrnoException) => err,
  );
}

describe("publicS3Error", () => {
  test("replaces provider text containing an access key", () => {
    const safe = publicS3Error(upstream("AccessDenied", `User ${ACCESS_KEY} is not authorized to list this bucket`));
    expect(safe.code).toBe("EACCES");
    expect(safe.message).toBe(S3_PUBLIC_MESSAGES.EACCES);
    expect(safe.message).not.toContain(ACCESS_KEY);
    expect(safe.message).not.toContain("not authorized to list this bucket");
  });

  test("replaces encoded session tokens and submitted secrets", () => {
    const encodedToken = encodeURIComponent(TOKEN);
    const tokenWithSecret = `prefix-${SECRET}-suffix`;
    const expired = publicS3Error(upstream("ExpiredToken", `Token ${TOKEN}, encoded ${encodedToken}`));
    expect(expired.code).toBe("EEXPIRED");
    expect(expired.message).toBe(S3_PUBLIC_MESSAGES.EEXPIRED);
    expect(expired.message).not.toContain(TOKEN);
    expect(expired.message).not.toContain(encodedToken);

    const invalid = publicS3Error(upstream("InvalidToken", `Rejected ${tokenWithSecret} for ${ACCESS_KEY}`));
    expect(invalid.code).toBe("EEXPIRED");
    expect(invalid.message).toBe(S3_PUBLIC_MESSAGES.EEXPIRED);
    expect(invalid.message).not.toContain(tokenWithSecret);
    expect(invalid.message).not.toContain(SECRET);
    expect(invalid.message).not.toContain(ACCESS_KEY);
  });

  test("never forwards an arbitrary provider code", () => {
    const safe = publicS3Error(upstream("OddProviderFailure", `Denied ${ACCESS_KEY}`, ACCESS_KEY));
    expect(safe.code).toBe("EUNKNOWN");
    expect(safe.message).toBe(S3_PUBLIC_MESSAGES.EUNKNOWN);
    expect(safe.message).not.toContain(ACCESS_KEY);

    const fakeCancellation = publicS3Error(upstream("Cancelled", `Provider said ${ACCESS_KEY}`, "ECANCELED"));
    expect(fakeCancellation.code).toBe("EUNKNOWN");
    expect(fakeCancellation.message).toBe(S3_PUBLIC_MESSAGES.EUNKNOWN);
    expect(fakeCancellation.message).not.toContain(ACCESS_KEY);
  });

  test("is idempotent for application-owned S3 errors", () => {
    const first = publicS3Error(upstream("AccessDenied", `User ${ACCESS_KEY} is not authorized`));
    const second = publicS3Error(first);
    expect(second.code).toBe(first.code);
    expect(second.message).toBe(first.message);
  });

  test("a provider cancellation cannot impersonate local cancellation", () => {
    const fake = Object.assign(new Error("Connection cancelled"), { code: "ECANCELED" });
    const safe = publicS3Error(fake);
    expect(safe.code).toBe("EUNKNOWN");
    expect(safe.message).toBe(S3_PUBLIC_MESSAGES.EUNKNOWN);

    const real = new ConnectionCancelledError();
    expect(publicS3Error(real)).toBe(real);
    expect(real.code).toBe("ECANCELED");
    expect(real.message).toBe("Connection cancelled");
  });

  test("keeps application-owned S3 setup messages but not provider EINVAL text", () => {
    const setup = publicS3Error(s3Error("EINVAL", "S3 endpoint must not include credentials"));
    expect(setup.code).toBe("EINVAL");
    expect(setup.message).toBe("S3 endpoint must not include credentials");

    const provider = publicS3Error(upstream("NoSuchBucket", `Bucket ${ACCESS_KEY} does not exist`));
    expect(provider.code).toBe("EINVAL");
    expect(provider.message).toBe(S3_PUBLIC_MESSAGES.EINVAL);
    expect(provider.message).not.toContain(ACCESS_KEY);
  });
});

describe("SessionManager S3 connect errors", () => {
  test("the shared connect path emits only application-owned copy", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw upstream("AccessDenied", `User ${ACCESS_KEY} failed with ${SECRET} and ${encodeURIComponent(TOKEN)}`);
    };

    const error = await caught(manager.connect(s3Profile()));
    expect(error.code).toBe("EACCES");
    expect(error.message).toBe(S3_PUBLIC_MESSAGES.EACCES);
    expect(error.message).not.toContain(ACCESS_KEY);
    expect(error.message).not.toContain(SECRET);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(encodeURIComponent(TOKEN));
  });

  test("application-owned S3 setup messages survive the shared connect path", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw s3Error("EINVAL", "S3 region is required");
    };
    const error = await caught(manager.connect(s3Profile()));
    expect(error.code).toBe("EINVAL");
    expect(error.message).toBe("S3 region is required");
  });

  test("a provider cancellation cannot pass through the shared connect path", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw Object.assign(new Error("Connection cancelled"), { code: "ECANCELED" });
    };
    const error = await caught(manager.connect(s3Profile()));
    expect(error.code).toBe("EUNKNOWN");
    expect(error.message).toBe(S3_PUBLIC_MESSAGES.EUNKNOWN);
  });

  test("app cancellation keeps its code through the shared connect path", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw new ConnectionCancelledError();
    };
    const error = await caught(manager.connect(s3Profile()));
    expect(error.code).toBe("ECANCELED");
    expect(error.message).toBe("Connection cancelled");
  });
});

describe("S3 listing errors after a successful connect", () => {
  test("the first listing is reduced to the same safe copy and preserves the internal code", async () => {
    let noted: NodeJS.ErrnoException | undefined;
    const manager = {
      protocol: () => "s3",
      s3Session: () => ({
        client: {
          send: async () => {
            throw upstream("InvalidAccessKeyId", `The key ${ACCESS_KEY} is invalid; token ${encodeURIComponent(TOKEN)}`);
          },
        },
        target: { bucket: "my-bucket", location: "/" },
      }),
      noteFailure: (_sessionId: string, err: NodeJS.ErrnoException) => {
        noted = err;
      },
    } as unknown as SessionManager;

    const error = await caught(new RemoteFiles(manager).list("s1", "/"));
    expect(noted?.code).toBe("EACCES");
    expect(error.code).toBe("EACCES");
    expect(error.message).toBe(S3_PUBLIC_MESSAGES.EACCES);
    expect(error.message).not.toContain(ACCESS_KEY);
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(encodeURIComponent(TOKEN));
  });

  test("a listing cannot treat a provider ECANCELED tuple as local cancellation", async () => {
    const manager = {
      protocol: () => "s3",
      s3Session: () => ({
        client: {
          send: async () => {
            throw Object.assign(new Error("Connection cancelled"), { code: "ECANCELED" });
          },
        },
        target: { bucket: "my-bucket", location: "/" },
      }),
      noteFailure: () => {},
    } as unknown as SessionManager;

    const error = await caught(new RemoteFiles(manager).list("s1", "/"));
    expect(error.code).toBe("EUNKNOWN");
    expect(error.message).toBe(S3_PUBLIC_MESSAGES.EUNKNOWN);
  });
});

describe("SSH authentication failures", () => {
  function passwordProfile(password: string): ConnectProfile {
    return { host: "files.example.com", port: 22, username: "deploy", auth: { method: "password", password } };
  }

  test("exhausted credentials get a stable application-owned code and text", () => {
    const error = connectionError(new Error("All configured authentication methods failed")) as NodeJS.ErrnoException;
    expect(error.code).toBe(SSH_AUTH_EXHAUSTED_CODE);
    expect(error.message).toBe(SSH_AUTH_EXHAUSTED_MESSAGE);
  });

  test("local cancellation is never redacted", () => {
    const cancelled = new ConnectionCancelledError();
    expect(redactConnectError(cancelled, passwordProfile("e"))).toBe(cancelled);
  });

  test("a one-character password redacts upstream text but preserves the fixed auth text", () => {
    const profile = passwordProfile("e");
    const fixed = redactConnectError(
      connectionError(new Error("All configured authentication methods failed")),
      profile,
    ) as Error;
    expect(fixed.message).toBe(SSH_AUTH_EXHAUSTED_MESSAGE);

    const arbitrary = redactConnectError(new Error("Rejected e"), profile) as Error;
    expect(arbitrary.message).toBe("R[redacted]j[redacted]ct[redacted]d [redacted]");
    expect(arbitrary.message).not.toContain("Rejected e");
  });

  test("a one-character passphrase is redacted from arbitrary upstream text", () => {
    const profile: ConnectProfile = {
      host: "files.example.com",
      port: 22,
      username: "deploy",
      auth: { method: "key", keyPath: "/tmp/id_ed25519", passphrase: "e" },
    };
    const arbitrary = redactConnectError(new Error("Bad e passphrase e"), profile) as Error;
    expect(arbitrary.message).toBe("Bad [redacted] passphras[redacted] [redacted]");
  });

  test("the shared connect path redacts SMB credentials despite an EAUTH code", async () => {
    const manager = new SessionManager({ verifyHostKey: async () => true, onStatus: () => {} });
    (manager as unknown as { openConnection: () => Promise<never> }).openConnection = async () => {
      throw Object.assign(new Error("SMB rejected PASSWORD-123"), { code: SSH_AUTH_EXHAUSTED_CODE });
    };
    const profile: ConnectProfile = {
      protocol: "smb",
      host: "nas.local",
      port: 445,
      username: "deploy",
      auth: { method: "password", password: "PASSWORD-123" },
      smb: { share: "Public" },
    };
    const error = await caught(manager.connect(profile));
    expect(error.message).toBe("SMB rejected [redacted]");
  });

  test("an EAUTH code does not exempt SMB or WebDAV secrets from redaction", () => {
    const smb: ConnectProfile = {
      protocol: "smb",
      host: "nas.local",
      port: 445,
      username: "deploy",
      auth: { method: "password", password: "PASSWORD-123" },
      smb: { share: "Public" },
    };
    const webdav: ConnectProfile = {
      protocol: "webdav",
      host: "dav.example.com",
      port: 80,
      username: "deploy",
      auth: { method: "password", password: "PASSWORD-456" },
      webdav: { root: "/" },
    };
    const smbError = Object.assign(new Error("Rejected PASSWORD-123"), { code: SSH_AUTH_EXHAUSTED_CODE });
    const webdavError = Object.assign(new Error("Rejected PASSWORD-456"), { code: SSH_AUTH_EXHAUSTED_CODE });
    expect((redactConnectError(smbError, smb) as Error).message).toBe("Rejected [redacted]");
    expect((redactConnectError(webdavError, webdav) as Error).message).toBe("Rejected [redacted]");
  });
});
