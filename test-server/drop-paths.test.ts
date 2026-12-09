import { describe, expect, test } from "bun:test";
import { planFinderDrop } from "../src/renderer/src/lib/drop-paths.utils";

describe("planFinderDrop", () => {
  test("groups one parent and deduplicates names", () => {
    const plan = planFinderDrop(["/Users/me/a.txt", "/Users/me/b.txt", "/Users/me/a.txt"], "/tmp/out", true);
    expect(plan.skippedSelf).toEqual([]);
    expect(plan.groups).toEqual([{ sourceBase: "/Users/me", names: ["a.txt", "b.txt"] }]);
  });

  test("keeps separate parent groups", () => {
    const plan = planFinderDrop(["/Users/me/a.txt", "/Volumes/work/b.txt"], "/tmp/out", false);
    expect(plan.groups).toEqual([
      { sourceBase: "/Users/me", names: ["a.txt"] },
      { sourceBase: "/Volumes/work", names: ["b.txt"] },
    ]);
  });

  test("handles a root parent and trailing slashes", () => {
    const plan = planFinderDrop(["/a/", "/b"], "/tmp/out", false);
    expect(plan.groups).toEqual([{ sourceBase: "/", names: ["a", "b"] }]);
  });

  test("ignores a local drop into the source folder but not a remote drop", () => {
    expect(planFinderDrop(["/Users/me/a.txt"], "/Users/me", true).groups).toEqual([]);
    expect(planFinderDrop(["/Users/me/a.txt"], "/Users/me", false).groups).toEqual([
      { sourceBase: "/Users/me", names: ["a.txt"] },
    ]);
  });

  test("refuses a local folder dropped into itself or a descendant", () => {
    const equal = planFinderDrop(["/Users/me/folder"], "/Users/me/folder", true);
    expect(equal.groups).toEqual([]);
    expect(equal.skippedSelf).toEqual(["/Users/me/folder"]);

    const descendant = planFinderDrop(["/Users/me/folder"], "/Users/me/folder/sub", true);
    expect(descendant.groups).toEqual([]);
    expect(descendant.skippedSelf).toEqual(["/Users/me/folder"]);
  });

  test("does not apply local skip rules to a remote target", () => {
    const plan = planFinderDrop(["/Users/me/folder"], "/Users/me/folder/sub", false);
    expect(plan.skippedSelf).toEqual([]);
    expect(plan.groups).toEqual([{ sourceBase: "/Users/me", names: ["folder"] }]);
  });
});
