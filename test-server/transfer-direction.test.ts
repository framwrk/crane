import { describe, expect, test } from "bun:test";
import { transferDirection } from "../src/shared/transfer/transfer.utils";

describe("transferDirection", () => {
  test("distinguishes uploads, downloads and remote copies", () => {
    expect(transferDirection({ kind: "local" }, { kind: "sftp", sessionId: "remote" })).toBe("upload");
    expect(transferDirection({ kind: "sftp", sessionId: "remote" }, { kind: "local" })).toBe("download");
    expect(transferDirection({ kind: "sftp", sessionId: "one" }, { kind: "sftp", sessionId: "two" })).toBe("remote");
    expect(transferDirection({ kind: "local" }, { kind: "local" })).toBe("copy");
  });
});
