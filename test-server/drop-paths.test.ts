import { canAcceptFinderDrop, planFinderDrop } from "../src/renderer/src/lib/drop-paths.utils";
import { describe, expect, test } from "bun:test";

const usable = { view: "files", cwd: "/home/crane", loading: false, error: null } as const;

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
    const local = planFinderDrop(["/Users/me/a.txt"], "/Users/me", true);
    expect(local.groups).toEqual([]);
    expect(local.skippedSameFolder).toEqual(["/Users/me/a.txt"]);
    expect(planFinderDrop(["/Users/me/a.txt"], "/Users/me", false)).toEqual({
      groups: [{ sourceBase: "/Users/me", names: ["a.txt"] }],
      skippedSelf: [],
      skippedSameFolder: [],
    });
  });

  test("does not treat a shared name prefix as an ancestor", () => {
    const plan = planFinderDrop(["/a/b"], "/a/bc", true);
    expect(plan.skippedSelf).toEqual([]);
    expect(plan.groups).toEqual([{ sourceBase: "/a", names: ["b"] }]);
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

describe("canAcceptFinderDrop", () => {
  const remote = {
    kind: "sftp",
    protocol: "sftp",
    sessionId: "session",
    host: "example.test",
    username: "crane",
    identity: { protocol: "sftp", host: "example.test", port: 22, username: "crane" },
  } as const;

  test("accepts Finder files on a usable, connected pane", () => {
    expect(canAcceptFinderDrop({ ...usable, backend: { kind: "local" } })).toBe(true);
    expect(canAcceptFinderDrop({ ...usable, backend: { ...remote, status: "connected" } })).toBe(true);
  });

  test("refuses a reconnecting remote pane even when its listing is still usable", () => {
    expect(canAcceptFinderDrop({ ...usable, backend: { ...remote, status: "reconnecting" } })).toBe(false);
  });

  test("refuses terminal view and unconnected panes", () => {
    expect(canAcceptFinderDrop({ ...usable, view: "terminal", backend: { kind: "local" } })).toBe(false);
    expect(canAcceptFinderDrop({ ...usable, backend: { kind: "none" } })).toBe(false);
  });
});
