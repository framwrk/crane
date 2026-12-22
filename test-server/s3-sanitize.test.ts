import { describe, expect, test } from "bun:test";
import { S3Files } from "../src/main/services/s3/s3-files";
import { S3_PUBLIC_MESSAGES } from "../src/main/services/s3/s3-client";
import type { SessionManager } from "../src/main/services/sftp/session-manager";
import { locationFor } from "../src/main/services/s3/s3-path";

const ACCESS_KEY = "AKIA-SYNTHETIC-ACCESS-ID";
const SECRET = "synthetic-secret-access-key";
const TOKEN = "synthetic-session-token";

function providerError(): Error {
  return Object.assign(new Error(`AccessDenied for ${ACCESS_KEY} secret ${SECRET} token ${TOKEN} request-id synthetic`), {
    name: "AccessDenied",
    $metadata: { httpStatusCode: 403 },
  });
}

class FailingClient {
  send<T>(): Promise<T> {
    return Promise.reject(providerError());
  }
}

function setup(): { service: S3Files; failures: NodeJS.ErrnoException[] } {
  const failures: NodeJS.ErrnoException[] = [];
  const sessions = {
    s3Session: () => ({ client: new FailingClient(), target: { bucket: "bucket", location: locationFor() } }),
    noteS3Failure: (_sessionId: string, err: NodeJS.ErrnoException) => failures.push(err),
  } as unknown as SessionManager;
  return { service: new S3Files(sessions, "session-1"), failures };
}

const actions: [string, (service: S3Files) => Promise<unknown>][] = [
  ["stat", (service) => service.stat("/file.txt")],
  ["mkdir", (service) => service.mkdir("/folder")],
  ["rename", (service) => service.rename("/a.txt", "/b.txt")],
  ["remove", (service) => service.remove("/folder")],
  ["readBytes", (service) => service.readBytes("/file.txt", 1024)],
  ["folderSize", (service) => service.folderSize("/folder")],
  ["list", (service) => service.list("/")],
];

describe("S3Files public errors", () => {
  for (const [name, action] of actions) {
    test(`${name} redacts provider text and keeps the code`, async () => {
      const { service, failures } = setup();
      const error = (await action(service).catch((err: NodeJS.ErrnoException) => err)) as NodeJS.ErrnoException;
      expect(error.code).toBe("EACCES");
      expect(error.message).toBe(S3_PUBLIC_MESSAGES.EACCES);
      expect(error.message).not.toContain(ACCESS_KEY);
      expect(error.message).not.toContain(SECRET);
      expect(error.message).not.toContain(TOKEN);
      expect(failures[0]?.code).toBe("EACCES");
    });
  }
});
