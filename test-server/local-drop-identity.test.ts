import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localDropIdentity } from "../src/main/services/transfer/local-drop-identity";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "crane-drop-identity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const caseFolder = join(root, "case-folder");
mkdirSync(join(caseFolder, "sub"), { recursive: true });
const caseInsensitive = existsSync(join(root, "CASE-FOLDER"));

test("matches a destination reached through a symlink", async () => {
  const folder = join(root, "linked-folder");
  const sub = join(folder, "sub");
  mkdirSync(sub, { recursive: true });
  const alias = join(root, "dest-alias");
  symlinkSync(sub, alias, "junction");

  const result = await localDropIdentity([folder], alias);
  expect(result.containers).toEqual([folder]);
  expect(result.sameFolder).toEqual([]);
});

test.skipIf(!caseInsensitive)("matches a case-variant destination", async () => {
  const result = await localDropIdentity([caseFolder], join(root, "CASE-FOLDER", "sub"));
  expect(result.containers).toEqual([caseFolder]);
  expect(result.sameFolder).toEqual([]);
});

test("matches the same folder reached through an alias", async () => {
  const real = join(root, "same-real");
  mkdirSync(real, { recursive: true });
  writeFileSync(join(real, "a.txt"), "a\n");
  const alias = join(root, "same-alias");
  symlinkSync(real, alias, "junction");

  const result = await localDropIdentity([join(real, "a.txt")], alias);
  expect(result.sameFolder).toEqual([join(real, "a.txt")]);
  expect(result.containers).toEqual([]);
});

test("matches a folder dropped into itself", async () => {
  const result = await localDropIdentity([caseFolder], caseFolder);
  expect(result.containers).toEqual([caseFolder]);
  expect(result.sameFolder).toEqual([]);
});

test("leaves unrelated paths alone", async () => {
  const elsewhere = join(root, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });

  const result = await localDropIdentity([join(root, "same-real", "a.txt")], elsewhere);
  expect(result).toEqual({ resolved: true, sameFolder: [], containers: [] });
});

test("reports an unresolved destination instead of no restrictions", async () => {
  const missing = join(root, "missing-dest");
  expect(await localDropIdentity([caseFolder], missing)).toEqual({ resolved: false, sameFolder: [], containers: [] });

  const deleted = join(root, "deleted-dest");
  mkdirSync(deleted);
  rmSync(deleted, { recursive: true });
  expect(await localDropIdentity([caseFolder], deleted)).toEqual({ resolved: false, sameFolder: [], containers: [] });
});
