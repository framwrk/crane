/**
 * Parse Crane's CHANGELOG.md (Keep a Changelog) for the What's New surfaces.
 *
 * Only the shapes the file uses are understood: `## [X.Y.Z] - YYYY-MM-DD`
 * release headings, `### Added` style section headings, and `- ` bullets.
 * Anything else, including the Unreleased section and link references, is
 * skipped rather than guessed at.
 */
import type { ChangeKind, ChangelogRelease, ChangelogSection, InlineSegment, WhatsNewPending } from "./changelog.types";
import { compareVersions, parseVersion } from "../version/version.utils";

const KINDS: readonly ChangeKind[] = ["added", "changed", "deprecated", "removed", "fixed", "security"];
const RELEASE_HEADING = /^## \[([^\]]+)\](?:\s+-\s+(\d{4}-\d{2}-\d{2}))?\s*$/;
const SECTION_HEADING = /^### (.+?)\s*$/;
const BULLET = /^[-*] (.*)$/;
const CONTINUATION = /^\s{2,}(\S.*)$/;

function kindOf(heading: string): ChangeKind | null {
  const kind = heading.trim().toLowerCase();
  return (KINDS as readonly string[]).includes(kind) ? (kind as ChangeKind) : null;
}

/** Sections and bullets from lines that sit under one release heading. */
function parseSections(lines: string[]): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  let current: ChangelogSection | null = null;
  let skipping = false;
  for (const line of lines) {
    const heading = SECTION_HEADING.exec(line);
    if (heading) {
      const kind = kindOf(heading[1]);
      skipping = kind === null;
      current = null;
      if (kind !== null) {
        current = sections.find((section) => section.kind === kind) ?? null;
        if (current === null) {
          current = { kind, items: [] };
          sections.push(current);
        }
      }
      continue;
    }
    if (skipping || current === null) continue;
    const bullet = BULLET.exec(line);
    if (bullet) {
      const text = bullet[1].trim();
      if (text.length > 0) current.items.push(text);
      continue;
    }
    const continuation = CONTINUATION.exec(line);
    if (continuation && current.items.length > 0) {
      const last = current.items.length - 1;
      current.items[last] = `${current.items[last]} ${continuation[1].trim()}`;
    }
  }
  return sections.filter((section) => section.items.length > 0);
}

/** Released versions, newest first as written; Unreleased is left out. */
export function parseChangelog(markdown: string): ChangelogRelease[] {
  const releases: ChangelogRelease[] = [];
  let open: { version: string; date: string | null; lines: string[] } | null = null;
  const close = (): void => {
    if (open) releases.push({ version: open.version, date: open.date, sections: parseSections(open.lines) });
    open = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      close();
      const heading = RELEASE_HEADING.exec(line);
      const version = heading ? parseVersion(heading[1]) : null;
      if (heading && version) {
        open = { version: `${version.major}.${version.minor}.${version.patch}`, date: heading[2] ?? null, lines: [] };
      }
      continue;
    }
    if (/^\[[^\]]+\]: /.test(line)) {
      close();
      continue;
    }
    open?.lines.push(line);
  }
  close();
  return releases;
}

/**
 * Sections from a GitHub Release body, which the release workflow fills from
 * CHANGELOG.md. Older auto-generated bodies have no section headings and
 * parse to an empty list.
 */
export function parseReleaseNotes(markdown: string | null | undefined): ChangelogSection[] {
  if (typeof markdown !== "string") return [];
  return parseSections(markdown.split(/\r?\n/));
}

export function findRelease(releases: ChangelogRelease[], version: string): ChangelogRelease | null {
  if (parseVersion(version) === null) return null;
  return releases.find((release) => compareVersions(release.version, version) === 0) ?? null;
}

/** Releases strictly newer than `after` and no newer than `upTo`, newest first. */
export function releasesBetween(releases: ChangelogRelease[], after: string | null, upTo: string): ChangelogRelease[] {
  return releases
    .filter((release) => compareVersions(release.version, upTo) <= 0)
    .filter((release) => after === null || compareVersions(release.version, after) > 0)
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Plain text runs and backtick code spans; link syntax keeps only its text. */
export function inlineSegments(text: string): InlineSegment[] {
  const segments: InlineSegment[] = [];
  const parts = text.split("`");
  const balanced = parts.length % 2 === 1;
  parts.forEach((part, index) => {
    const code = balanced && index % 2 === 1;
    const value = code ? part : part.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");
    if (value.length === 0) return;
    if (!balanced && index > 0) {
      const last = segments[segments.length - 1];
      if (last && !last.code) {
        last.text += `\`${value}`;
        return;
      }
    }
    segments.push({ text: value, code });
  });
  return segments;
}

/**
 * Whether to show the post-update notes at launch.
 *
 * `stored` is the last version whose notes were shown. With no record, a
 * launch that finds earlier app state is an upgrade from a version before this
 * record existed; a launch without it is a fresh install and shows nothing.
 */
export function decideWhatsNew(
  stored: string | null,
  current: string,
  hasEarlierState: boolean,
): { pending: WhatsNewPending | null; record: string | null } {
  if (parseVersion(current) === null) return { pending: null, record: null };
  if (stored === null || parseVersion(stored) === null) {
    return hasEarlierState
      ? { pending: { version: current, previousVersion: null }, record: null }
      : { pending: null, record: current };
  }
  if (compareVersions(current, stored) > 0) return { pending: { version: current, previousVersion: stored }, record: null };
  if (compareVersions(current, stored) < 0) return { pending: null, record: current };
  return { pending: null, record: null };
}
