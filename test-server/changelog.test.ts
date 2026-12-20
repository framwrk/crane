import {
  decideWhatsNew,
  findRelease,
  inlineSegments,
  parseChangelog,
  parseReleaseNotes,
  releasesBetween,
} from "../src/shared/changelog/changelog.utils";
import { describe, expect, test } from "bun:test";
import { join } from "path";

const SAMPLE = `# Changelog

Intro text with a [link](https://example.com).

## [Unreleased]

### Added

- Not released yet.

## [1.2.0] - 2026-12-20

### Added

- New thing with \`code\`.
- Wrapped item that
  continues here.

### Notes

- Ignored section.

### Fixed

- A fix.

## [1.1.0] - 2026-12-01

### Changed

- Older change.

## [1.0.0]

### Added

- First release.

[Unreleased]: https://example.com/compare/v1.2.0...HEAD
[1.2.0]: https://example.com/compare/v1.1.0...v1.2.0
`;

describe("parseChangelog", () => {
  const releases = parseChangelog(SAMPLE);

  test("reads released versions in file order and skips Unreleased", () => {
    expect(releases.map((release) => release.version)).toEqual(["1.2.0", "1.1.0", "1.0.0"]);
  });

  test("keeps dates, known sections, and wrapped bullets", () => {
    expect(releases[0]).toEqual({
      version: "1.2.0",
      date: "2026-12-20",
      sections: [
        { kind: "added", items: ["New thing with `code`.", "Wrapped item that continues here."] },
        { kind: "fixed", items: ["A fix."] },
      ],
    });
    expect(releases[2]?.date).toBeNull();
  });

  test("link references do not leak into the last release", () => {
    expect(releases[2]?.sections).toEqual([{ kind: "added", items: ["First release."] }]);
  });
});

describe("the repository CHANGELOG.md", () => {
  test("parses every release with at least one item", async () => {
    const source = await Bun.file(join(import.meta.dir, "..", "CHANGELOG.md")).text();
    const releases = parseChangelog(source);
    expect(releases.length).toBeGreaterThan(0);
    for (const release of releases) {
      expect(release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(release.sections.flatMap((section) => section.items).length).toBeGreaterThan(0);
    }
  });

  test("covers the version in package.json", async () => {
    const source = await Bun.file(join(import.meta.dir, "..", "CHANGELOG.md")).text();
    const { version } = (await Bun.file(join(import.meta.dir, "..", "package.json")).json()) as { version: string };
    expect(findRelease(parseChangelog(source), version)).not.toBeNull();
  });
});

describe("parseReleaseNotes", () => {
  test("reads a body published from the changelog", () => {
    const body = "### Changed\n\n- Faster.\n\n**Full Changelog**: https://example.com\n";
    expect(parseReleaseNotes(body)).toEqual([{ kind: "changed", items: ["Faster."] }]);
  });

  test("auto-generated bodies and missing bodies give nothing", () => {
    expect(parseReleaseNotes("## What's Changed\n* fix: thing by @someone in #1\n")).toEqual([]);
    expect(parseReleaseNotes(null)).toEqual([]);
  });
});

describe("findRelease and releasesBetween", () => {
  const releases = parseChangelog(SAMPLE);

  test("findRelease matches a version, tolerating a leading v", () => {
    expect(findRelease(releases, "v1.1.0")?.version).toBe("1.1.0");
    expect(findRelease(releases, "9.9.9")).toBeNull();
    expect(findRelease(releases, "nope")).toBeNull();
  });

  test("releasesBetween is exclusive of the start and inclusive of the end", () => {
    expect(releasesBetween(releases, "1.0.0", "1.2.0").map((r) => r.version)).toEqual(["1.2.0", "1.1.0"]);
    expect(releasesBetween(releases, null, "1.1.0").map((r) => r.version)).toEqual(["1.1.0", "1.0.0"]);
  });
});

describe("inlineSegments", () => {
  test("splits backtick code and strips link and bold syntax", () => {
    expect(inlineSegments("Expand `~` in [paths](https://x) **now**")).toEqual([
      { text: "Expand ", code: false },
      { text: "~", code: true },
      { text: " in paths now", code: false },
    ]);
  });

  test("an unmatched backtick stays literal", () => {
    expect(inlineSegments("a ` b")).toEqual([{ text: "a ` b", code: false }]);
  });
});

describe("decideWhatsNew", () => {
  test("a fresh install records the version and shows nothing", () => {
    expect(decideWhatsNew(null, "1.2.0", false)).toEqual({ pending: null, record: "1.2.0" });
  });

  test("an upgrade from before the record shows the current notes", () => {
    expect(decideWhatsNew(null, "1.2.0", true)).toEqual({
      pending: { version: "1.2.0", previousVersion: null },
      record: null,
    });
  });

  test("an upgrade shows notes since the last version seen", () => {
    expect(decideWhatsNew("1.0.0", "1.2.0", true)).toEqual({
      pending: { version: "1.2.0", previousVersion: "1.0.0" },
      record: null,
    });
  });

  test("the same version shows nothing and a downgrade re-records", () => {
    expect(decideWhatsNew("1.2.0", "1.2.0", true)).toEqual({ pending: null, record: null });
    expect(decideWhatsNew("1.3.0", "1.2.0", true)).toEqual({ pending: null, record: "1.2.0" });
  });
});
