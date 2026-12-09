import { expect, test } from "bun:test";
import type { Entry } from "../src/shared/fs/fs.types";
import { visibleEntries } from "../src/renderer/src/lib/entry.utils";

function entry(name: string, hidden: boolean): Entry {
  return { name, path: `/x/${name}`, kind: "file", size: 1, mtimeMs: 1, mode: 0o644, hidden };
}

test("transfer staging files stay hidden even with Show Hidden on", () => {
  const entries = [entry(".crane-0000.crane-part", true), entry("report.txt", false)];
  expect(visibleEntries(entries, "name", "asc", true).map((e) => e.name)).toEqual(["report.txt"]);
  expect(visibleEntries(entries, "name", "asc", false).map((e) => e.name)).toEqual(["report.txt"]);
});

test("other hidden files still follow the Show Hidden preference", () => {
  const entries = [entry(".env", true), entry("report.txt", false)];
  expect(visibleEntries(entries, "name", "asc", true).map((e) => e.name)).toEqual([".env", "report.txt"]);
  expect(visibleEntries(entries, "name", "asc", false).map((e) => e.name)).toEqual(["report.txt"]);
});
