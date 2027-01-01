import { createLocalPath, expandHome, localPath, remotePath } from "../src/shared/path/path.utils";
import { describe, expect, test } from "bun:test";
import { normalizeBookmarkPath } from "../src/shared/bookmark/bookmark.utils";
import { normalizeComparisonRoot } from "../src/shared/comparison/comparison.utils";

describe("expandHome", () => {
  const home = "/Users/crane";

  test("expands a bare ~ and a ~/ prefix", () => {
    expect(expandHome("~", home)).toBe(home);
    expect(expandHome("~/", home)).toBe(home);
    expect(expandHome("~/Downloads/tmp", home)).toBe("/Users/crane/Downloads/tmp");
  });

  test("leaves other paths untouched", () => {
    expect(expandHome("/Users/crane/Downloads", home)).toBe("/Users/crane/Downloads");
    expect(expandHome("Downloads/tmp", home)).toBe("Downloads/tmp");
    expect(expandHome("~crane/Downloads", home)).toBe("~crane/Downloads");
    expect(expandHome("~/../tmp", home)).toBe("/Users/tmp");
  });
});

test("localPath and remotePath stay separate objects", () => {
  expect(localPath).not.toBe(remotePath);
});

const win = createLocalPath(true);
const mac = createLocalPath(false);

describe("Windows local paths", () => {
  test("native paths become one forward-slash form and convert back", () => {
    for (const p of ["C:\\Users\\Johnny", "c:/Users/Johnny/", "C:\\Users\\.\\x\\..\\Johnny"]) {
      expect(win.fromNative(p)).toBe("C:/Users/Johnny");
    }
    expect(win.fromNative("d:")).toBe("D:/");
    expect(win.fromNative("\\\\nas\\media\\tv")).toBe("//nas/media/tv");
    expect(win.fromNative("")).toBe("");
    expect(win.toNative("C:/Users/Johnny")).toBe("C:\\Users\\Johnny");
    expect(win.toNative("//nas/media/tv")).toBe("\\\\nas\\media\\tv");
  });

  test("drives and shares are roots that .. and dirname cannot leave", () => {
    expect(win.dirname("C:/Users/Johnny")).toBe("C:/Users");
    expect(win.dirname("C:/Users")).toBe("C:/");
    expect(win.dirname("C:/")).toBe("C:/");
    expect(win.dirname("//nas/media/tv")).toBe("//nas/media/");
    expect(win.dirname("//nas/media/")).toBe("//nas/media/");
    expect(win.normalize("C:/../../x")).toBe("C:/x");
    expect(win.join("C:/", "x", "..", "..", "y")).toBe("C:/y");
    expect(["C:/", "c:", "//nas/media", "/"].map(win.isRoot)).toEqual([true, true, true, true]);
    expect(["C:/x", "//nas/media/tv", "", "x"].map(win.isRoot)).toEqual([false, false, false, false]);
  });

  test("join keeps one slash after a root and does not read a share out of its parts", () => {
    expect(win.join("C:/", "x")).toBe("C:/x");
    expect(win.join("//nas/media/", "tv")).toBe("//nas/media/tv");
    expect(win.join("/", "a/b")).toBe("/a/b");
    expect(win.join("C:/a", "D:/b")).toBe("C:/a/D:/b");
    expect(win.basename("C:/a/b.txt")).toBe("b.txt");
    expect(win.extname("C:\\a\\b.txt")).toBe(".txt");
  });

  test("absolute means a drive, a share, or a leading slash", () => {
    expect(["C:/", "c:\\x", "\\\\nas\\s", "/x"].map(win.isAbsolute)).toEqual([true, true, true, true]);
    expect(["C:x", "x", "", "~/x"].map(win.isAbsolute)).toEqual([false, false, false, false]);
  });

  test("segments start at the drive or share", () => {
    expect(win.segments("C:/Users/Johnny")).toEqual([
      { name: "C:", path: "C:/" },
      { name: "Users", path: "C:/Users" },
      { name: "Johnny", path: "C:/Users/Johnny" },
    ]);
    expect(win.segments("//nas/media/tv")[0]).toEqual({ name: "\\\\nas\\media", path: "//nas/media/" });
    expect(win.segments("x/y")).toEqual([]);
  });

  test("expandHome takes either slash after ~", () => {
    expect(expandHome("~\\.ssh\\id", "C:\\Users\\J", win)).toBe("C:/Users/J/.ssh/id");
    expect(expandHome("~/.ssh/id", "C:/Users/J", win)).toBe("C:/Users/J/.ssh/id");
    expect(expandHome("~\\x", "/Users/j", mac)).toBe("~\\x");
  });

  test("bookmark and comparison roots are accepted for the local side only", () => {
    expect(normalizeBookmarkPath("c:\\Work\\", win)).toBe("C:/Work");
    expect(normalizeBookmarkPath("C:\\Work\\..\\x", win)).toBeNull();
    expect(normalizeBookmarkPath("C:/Work")).toBeNull();
    expect(normalizeComparisonRoot("C:\\Work\\", win)).toBe("C:/Work");
    expect(normalizeComparisonRoot("C:\\Work\\..\\x", win)).toBeNull();
    expect(normalizeComparisonRoot("C:/Work")).toBeNull();
  });
});

describe("file names", () => {
  test("a child name can never lead out of its folder", () => {
    for (const name of ["", ".", "..", "a/b"]) {
      expect(win.isChildName(name)).toBe(false);
      expect(mac.isChildName(name)).toBe(false);
    }
    for (const name of ["..\\x", "a\\b", "C:x", "a:stream", ".. ", "..."]) expect(win.isChildName(name)).toBe(false);
    expect(mac.isChildName("a\\b:c")).toBe(true);
    expect(win.isChildName("..foo")).toBe(true);
  });

  test("Windows refuses what it cannot store, and safeName makes it storable", () => {
    const bad = [
      "a\\b",
      "a:b",
      "a?",
      "a*",
      "<a",
      "a>",
      'a"',
      "a|b",
      "a\tb",
      "a.",
      "a ",
      "..",
      "",
      "nul",
      "COM1.txt",
      "con .x",
      "LPT\u00b9",
    ];
    for (const name of bad) {
      expect(win.nameProblem(name)).not.toBeNull();
      expect(win.nameProblem(win.safeName(name))).toBeNull();
      expect(win.isChildName(win.safeName(name))).toBe(true);
    }
    for (const name of ["a.b", ".env", "console.log", "com10", "naïve 名前.txt", "-"]) {
      expect(win.nameProblem(name)).toBeNull();
      expect(win.safeName(name)).toBe(name);
    }
  });

  test("macOS and server names are not restricted", () => {
    for (const lib of [mac, remotePath]) {
      expect(lib.nameProblem("a\\b:c?.")).toBeNull();
      expect(lib.safeName("a\\b:c?.")).toBe("a\\b:c?.");
      expect(lib.fromNative("/a\\b/")).toBe("/a\\b/");
    }
  });
});
