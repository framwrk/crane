import { describe, expect, test } from "bun:test";
import { S3Service } from "../src/main/services/s3/s3.service";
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

function setup(): { service: S3Service; failures: NodeJS.ErrnoException[] } {
  const failures: NodeJS.ErrnoException[] = [];
  const sessions = {
    s3Session: () => ({ client: new FailingClient(), target: { bucket: "bucket", location: locationFor() } }),
    noteS3Failure: (_sessionId: string, err: NodeJS.ErrnoException) => failures.push(err),
  } as unknown as SessionManager;
  return { service: new S3Service(sessions), failures };
}

const actions: [string, (service: S3Service) => Promise<unknown>][] = [
  ["stat", (service) => service.stat("session-1", "/file.txt")],
  ["mkdir", (service) => service.mkdir("session-1", "/folder")],
  ["mkdirUnique", (service) => service.mkdirUnique("session-1", "/")],
  ["rename", (service) => service.rename("session-1", "/a.txt", "/b.txt")],
  ["removeRecursive", (service) => service.removeRecursive("session-1", "/folder")],
  ["readBytes", (service) => service.readBytes("session-1", "/file.txt", 1024)],
  ["folderSize", (service) => service.folderSize("session-1", "/folder")],
  ["list", (service) => service.list("session-1", "/")],
];

describe("S3Service public errors", () => {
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
