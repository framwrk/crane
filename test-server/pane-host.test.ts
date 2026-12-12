import { describe, expect, test } from "bun:test";
import { paneHostLabel } from "../src/renderer/src/lib/pane-host.utils";

describe("paneHostLabel", () => {
  test("shows the host for host-only protocols", () => {
    expect(paneHostLabel("10.0.0.5")).toBe("10.0.0.5");
  });

  test("shows the bucket for S3", () => {
    expect(paneHostLabel("s3.amazonaws.com", { bucket: "photos" })).toBe("photos");
  });

  test("falls back to the host when S3 has no bucket", () => {
    expect(paneHostLabel("s3.amazonaws.com", { bucket: "" })).toBe("s3.amazonaws.com");
  });

  test("appends the SMB share", () => {
    expect(paneHostLabel("nas.local", { share: "media" })).toBe("nas.local/media");
  });

  test("ignores an empty SMB share", () => {
    expect(paneHostLabel("nas.local", { share: "" })).toBe("nas.local");
  });
});
