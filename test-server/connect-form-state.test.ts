import { describe, expect, test } from "bun:test";
import type { Favorite } from "../src/shared/favorite/favorite.types";
import { s3ProviderChanged } from "../src/renderer/src/components/connection/connect-form.utils";

const editing = { id: "favorite", authMethod: "password", secretStored: true } as Favorite;

describe("s3ProviderChanged", () => {
  test("a stale S3 preset does not affect a non-S3 edit", () => {
    expect(s3ProviderChanged("sftp", editing, undefined, "gcs")).toBe(false);
    expect(s3ProviderChanged("sftp", editing, "b2", "gcs")).toBe(false);
  });

  test("S3 edits still detect a changed provider", () => {
    expect(s3ProviderChanged("s3", editing, undefined, "gcs")).toBe(true);
    expect(s3ProviderChanged("s3", editing, "b2", "gcs")).toBe(true);
    expect(s3ProviderChanged("s3", editing, "gcs", "gcs")).toBe(false);
  });

  test("new favorites have no saved provider", () => {
    expect(s3ProviderChanged("s3", null, undefined, "gcs")).toBe(false);
  });
});
